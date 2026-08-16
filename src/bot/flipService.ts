/**
 * Flip service: turn a filled bid ladder into an ask ladder.
 *
 * Lives outside bot.ts because both the Flip button and the auto-flip watcher drive it,
 * and it needs no Telegram context — callers pass a `notify` sink.
 */
import type { DexId, SupportedChainId } from '../config.js';
import {
  getLadderIdFor,
  getLedgerEntries,
  getFlipLineageFor,
  getPositionTpSl,
  listFlipGroupPositions,
  listLadderPositions,
  markClosed,
  recordFlip,
  recordLedger,
  recordOpenPosition,
  setLadderFlipLineage,
  setPositionLabel,
  setPositionTpSl,
  recordPendingFlip,
  markPendingFlipAttempt,
  clearPendingFlip,
  listPendingFlips,
  getPendingFlip,
  type PendingFlip,
} from '../db/index.js';
import { listPositionsFast } from '../chain/positions.js';
import { getTokenBalance, getTokenMeta, humanToFloat } from '../chain/tokens.js';
import { formatUsd, getTokenPriceUsd } from '../price/dexscreener.js';
import {
  ASK_MINT_ATTEMPTS,
  askUpsideToWidthPercent,
  carriedBasisUsd,
  flipLadderToAsk,
  FlipMintError,
  mintAskLadder,
  resolveAskRange,
  type AskWidthMode,
} from '../chain/flip.js';
import type { MintResult } from '../chain/mint.js';
import type { Address } from 'viem';
import { computePositionPnl } from '../pnl/compute.js';

/** Real (non-internal) withdrawals + fees already taken out of a set of positions. */
function realizedOut(
  chainId: SupportedChainId,
  tokenIds: string[],
): { withdrawalsUsd: number; feesUsd: number } {
  let withdrawalsUsd = 0;
  let feesUsd = 0;
  for (const id of tokenIds) {
    for (const e of getLedgerEntries(chainId, id)) {
      if (e.internal) continue;
      if (e.kind === 'withdrawal') withdrawalsUsd += e.usd || 0;
      else if (e.kind === 'fee_claim') feesUsd += e.usd || 0;
    }
  }
  return { withdrawalsUsd, feesUsd };
}

/**
 * Record a freshly minted ask ladder: positions, lineage, and the carried cost basis.
 *
 * Shared by the flip and by the resume path, so a ladder minted on retry is booked
 * identically to one minted inline — including the basis, which exists nowhere on-chain
 * and would be lost if a resume had to reconstruct it from market value.
 */
async function bookAskLadder(params: {
  chainId: SupportedChainId;
  mint: MintResult;
  baseToken: Address;
  basisUsd: number;
  flipGroupId: string;
  generation: number;
  dex: DexId;
  label: string | null;
  tpSl: { enabled: boolean; tpPercent: number | null; slPercent: number | null };
}): Promise<{ newLadderId: string; rungCount: number }> {
  const { chainId, mint, flipGroupId, generation } = params;
  const newLadderId = `ld_${mint.hash.slice(2, 14)}`;
  const legs =
    mint.legs && mint.legs.length > 0
      ? mint.legs
      : [
          {
            tokenId: mint.tokenId,
            tickLower: mint.tickLower,
            tickUpper: mint.tickUpper,
            amount: mint.depositAmount,
          },
        ];
  const totalLeg = legs.reduce((a, l) => a + l.amount, 0n);
  const baseMeta = await getTokenMeta(chainId, params.baseToken);

  for (const [i, leg] of legs.entries()) {
    recordOpenPosition({
      chainId,
      tokenId: leg.tokenId.toString(),
      poolAddress: String(mint.poolAddress),
      token0: mint.token0,
      token1: mint.token1,
      fee: mint.fee,
      tickLower: leg.tickLower,
      tickUpper: leg.tickUpper,
      protocol: mint.protocol ?? 'v4',
      dex: mint.dex ?? params.dex,
      ladderId: newLadderId,
      rungIndex: i,
      flipGroupId,
      generation,
      side: 'ask',
    });
    // Basis is split by the rung's share of the redeployed tokens, so per-rung PnL stays
    // proportional even though the ladder is only meaningful as a whole.
    const share = totalLeg > 0n ? Number(leg.amount) / Number(totalLeg) : 1 / legs.length;
    recordLedger({
      chainId,
      tokenId: leg.tokenId.toString(),
      kind: 'deposit',
      tokenAddress: params.baseToken,
      amountRaw: leg.amount.toString(),
      amountHuman: humanToFloat(leg.amount, baseMeta.decimals),
      usd: params.basisUsd * share,
      txHash: mint.hash,
      internal: true,
    });
    if (params.label) setPositionLabel(chainId, leg.tokenId.toString(), params.label);
  }

  // Carry TP/SL enrollment: the watcher keys on ladder units, and a flip that silently
  // unenrolled would leave the new position unwatched.
  if (params.tpSl.enabled) {
    setPositionTpSl(chainId, legs[0].tokenId.toString(), {
      enabled: true,
      tpPercent: params.tpSl.tpPercent,
      slPercent: params.tpSl.slPercent,
    });
  }

  return { newLadderId, rungCount: legs.length };
}

export type FlipOutcome = {
  ok: boolean;
  message: string;
  newLadderId?: string;
  /** set when the ask mint failed and the flip was parked for retry */
  pendingFlipId?: string;
};

/**
 * Close a filled bid ladder and redeploy the tokens it bought as an ask ladder above
 * market. Shared by the Flip button and the auto-flip watcher.
 *
 * Accounting: the close is booked as an *internal* withdrawal and the new ladder's deposit
 * as an *internal* deposit carrying the old cost basis, so the round trip nets out and the
 * trade's PnL stays continuous across the flip. Only the quote handed back to the wallet
 * on a partial flip is a real withdrawal.
 */
export async function executeFlipLadder(params: {
  chainId: SupportedChainId;
  tokenId: bigint;
  protocol: 'v3' | 'v4';
  dex: DexId;
  askWidthMode: AskWidthMode;
  askWidthPercent: number;
  notify: (text: string) => Promise<void>;
}): Promise<FlipOutcome> {
  const { chainId, tokenId, protocol, dex, askWidthMode, askWidthPercent, notify } = params;

  const ladderId = getLadderIdFor(chainId, tokenId.toString());
  if (!ladderId) {
    return { ok: false, message: '❌ Flip is only for bid-ask ladders — this is a single position.' };
  }
  const rungs = listLadderPositions(chainId, ladderId, 'open');
  if (rungs.length === 0) {
    return { ok: false, message: '❌ No open rungs left in this ladder.' };
  }

  const lineage = getFlipLineageFor(chainId, tokenId.toString());
  if (lineage?.side === 'ask') {
    return {
      ok: false,
      message: '❌ Already an ask ladder — it is the exit. Close it to realize.',
    };
  }

  // Live legs for fill state + pool identity.
  const open = await listPositionsFast(chainId);
  const wanted = new Set(rungs.map((r) => r.tokenId));
  const members = open.filter((p) => wanted.has(p.tokenId.toString()));
  if (members.length === 0) {
    return { ok: false, message: '❌ Could not read the ladder on-chain — try /list and retry.' };
  }
  const head = members[0];

  // Cost basis carried forward, snapshotted BEFORE the close rewrites the ledger.
  const priorIds = lineage
    ? listFlipGroupPositions(chainId, lineage.flipGroupId, 'all').map((p) => p.tokenId)
    : rungs.map((r) => r.tokenId);
  const priorParts = await Promise.all(
    priorIds.map((id) => computePositionPnl(chainId, id, null)),
  );
  const priorDepositsUsd = priorParts.reduce((a, p) => a + p.depositsUsd, 0);
  const priorOut = realizedOut(chainId, priorIds);

  let flip: Awaited<ReturnType<typeof flipLadderToAsk>>;
  try {
    flip = await flipLadderToAsk({
      chainId,
      ladderId,
      rungs,
      members,
      protocol,
      dex,
      askWidthMode,
      askWidthPercent,
      poolKey: head.poolKey,
      poolId: head.poolId,
      poolAddress: String(head.poolAddress ?? head.poolId ?? ''),
    });
  } catch (e) {
    if (e instanceof FlipMintError) {
      // The bid is closed and the bag is in the wallet, but the ask never landed. Book the
      // close as a real exit so PnL is not left dangling, then park the flip with
      // everything a retry needs — above all the carried basis, which exists nowhere
      // on-chain and would be lost if the resume had to infer it from market value.
      let closeWithdrawn = 0;
      let closeFees = 0;
      for (const c of e.close.closed) {
        closeWithdrawn += c.withdrawalUsd - c.feesPortionUsd;
        closeFees += c.feesPortionUsd;
        recordLedger({
          chainId,
          tokenId: c.tokenId.toString(),
          kind: 'withdrawal',
          usd: c.withdrawalUsd - c.feesPortionUsd,
          amountHuman: c.amount0Human + c.amount1Human,
          txHash: c.hash,
        });
        if (c.feesPortionUsd > 0) {
          recordLedger({
            chainId,
            tokenId: c.tokenId.toString(),
            kind: 'fee_claim',
            usd: c.feesPortionUsd,
            txHash: c.hash,
          });
        }
        markClosed(chainId, c.tokenId.toString());
      }

      // Resolve the range now, from the bid's own ticks, so a retry hours later still
      // anchors at that bid's floor rather than at whatever spot happens to be then.
      const plan = resolveAskRange({
        mode: askWidthMode,
        askWidthPercent,
        currentTick: head.currentTick,
        bidRungs: rungs,
        askIsToken0: e.baseToken.toLowerCase() === head.token0.toLowerCase(),
      });
      const tpSl = getPositionTpSl(chainId, rungs[0].tokenId);
      const pending =
        e.baseRecovered > 0n
          ? recordPendingFlip({
              chainId,
              flipGroupId: lineage?.flipGroupId ?? `fg_${ladderId}`,
              generation: (lineage?.generation ?? 0) + 1,
              fromLadderId: ladderId,
              poolAddress: String(head.poolAddress ?? head.poolId ?? ''),
              poolId: head.poolId,
              poolKey: head.poolKey,
              protocol,
              dex,
              baseToken: e.baseToken,
              baseAmountRaw: e.baseRecovered.toString(),
              quoteToken:
                head.token0.toLowerCase() === e.baseToken.toLowerCase()
                  ? head.token1
                  : head.token0,
              quoteLeftRaw: '0',
              // The close above was booked as a real exit, so the retry's basis is simply
              // what the bag cost: deposits less whatever was realized before this flip.
              carriedBasisUsd: carriedBasisUsd({
                priorDepositsUsd,
                priorWithdrawalsUsd: priorOut.withdrawalsUsd,
                quoteReturnedUsd: 0,
              }),
              withdrawnUsd: closeWithdrawn,
              feesUsd: closeFees,
              filled: 0,
              askWidthPercent,
              askWidthMode,
              askResolvedWidthPercent: plan.widthPercent,
              askAnchorTick: plan.anchorTick ?? null,
              label: rungs[0]?.label ?? null,
              tpSlEnabled: !!tpSl?.tpSlEnabled,
              tpPercent: tpSl?.tpPercent ?? null,
              slPercent: tpSl?.slPercent ?? null,
              lastError: e.message,
            })
          : null;

      const human = humanToFloat(e.baseRecovered, e.baseDecimals);
      return {
        ok: false,
        pendingFlipId: pending?.id,
        message:
          `⚠️ Flip half-done: the bid ladder closed but the ask mint failed after ` +
          `${ASK_MINT_ATTEMPTS} tries.\n` +
          `${e.message}\n\n` +
          `You hold ~${human.toFixed(6)} of the token in the wallet — nothing is stuck ` +
          `on-chain.\n` +
          (pending
            ? `Parked for retry: it resumes automatically on the next watcher tick, or ` +
              `tap Retry ask. Cost basis ${formatUsd(pending.carriedBasisUsd)} is saved, ` +
              `so PnL stays continuous when it lands.`
            : `Paste the CA to redeploy, or /tokens to sell.`),
      };
    }
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, message: `❌ Flip failed: ${msg.slice(0, 500)}` };
  }

  const { close, mint } = flip;

  // ── book the close ────────────────────────────────────────────────────────
  const quotePx = (await getTokenPriceUsd(chainId, flip.quoteToken)) ?? 0;
  const quoteReturnedUsd =
    quotePx * humanToFloat(flip.quoteReturned, flip.quoteDecimals);
  const totalWithdrawal = close.withdrawalUsd - close.feesPortionUsd;
  // Everything except the quote handed back is an internal transfer into the ask ladder.
  const internalShare =
    totalWithdrawal > 0
      ? Math.min(1, Math.max(0, (totalWithdrawal - quoteReturnedUsd) / totalWithdrawal))
      : 0;

  for (const c of close.closed) {
    const principal = c.withdrawalUsd - c.feesPortionUsd;
    recordLedger({
      chainId,
      tokenId: c.tokenId.toString(),
      kind: 'withdrawal',
      usd: principal * internalShare,
      amountHuman: c.amount0Human + c.amount1Human,
      txHash: c.hash,
      internal: true,
    });
    if (principal * (1 - internalShare) > 0) {
      recordLedger({
        chainId,
        tokenId: c.tokenId.toString(),
        kind: 'withdrawal',
        usd: principal * (1 - internalShare),
        txHash: c.hash,
      });
    }
    if (c.feesPortionUsd > 0) {
      recordLedger({
        chainId,
        tokenId: c.tokenId.toString(),
        kind: 'fee_claim',
        usd: c.feesPortionUsd,
        txHash: c.hash,
      });
    }
    markClosed(chainId, c.tokenId.toString());
  }

  // ── book the new ask ladder at carried basis ──────────────────────────────
  const flipGroupId = lineage?.flipGroupId ?? `fg_${ladderId}`;
  const generation = (lineage?.generation ?? 0) + 1;
  if (!lineage) {
    setLadderFlipLineage(chainId, ladderId, { flipGroupId, generation: 0, side: 'bid' });
  }

  const basis = carriedBasisUsd({
    priorDepositsUsd,
    priorWithdrawalsUsd: priorOut.withdrawalsUsd,
    quoteReturnedUsd,
  });

  const tpSlPrior = getPositionTpSl(chainId, rungs[0].tokenId);
  const { newLadderId, rungCount } = await bookAskLadder({
    chainId,
    mint,
    baseToken: flip.baseToken,
    basisUsd: basis,
    flipGroupId,
    generation,
    dex,
    label: rungs[0]?.label ?? null,
    tpSl: {
      enabled: !!tpSlPrior?.tpSlEnabled,
      tpPercent: tpSlPrior?.tpPercent ?? null,
      slPercent: tpSlPrior?.slPercent ?? null,
    },
  });
  const baseMeta = await getTokenMeta(chainId, flip.baseToken);

  recordFlip({
    chainId,
    flipGroupId,
    generation,
    fromLadderId: ladderId,
    toLadderId: newLadderId,
    withdrawnUsd: totalWithdrawal,
    feesUsd: close.feesPortionUsd,
    carriedBasisUsd: basis,
    baseAmountRaw: flip.baseDeployed.toString(),
    baseToken: flip.baseToken,
    quoteLeftRaw: flip.quoteReturned.toString(),
    quoteToken: flip.quoteToken,
    filled: flip.filled,
  });

  const baseHuman = humanToFloat(flip.baseDeployed, baseMeta.decimals);
  const quoteHuman = humanToFloat(flip.quoteReturned, flip.quoteDecimals);
  const quoteMeta = await getTokenMeta(chainId, flip.quoteToken);
  const partial =
    flip.quoteReturned > 0n
      ? `\nUnfilled quote returned to wallet: ${quoteHuman.toFixed(6)} ${quoteMeta.symbol}` +
        ` (${formatUsd(quoteReturnedUsd)})`
      : '';
  const failedNote =
    close.failed.length > 0
      ? `\n⚠️ ${close.failed.length} rung(s) would not close and are still open: ` +
        close.failed.map((f) => `#${f.tokenId}`).join(', ')
      : '';

  await notify(
    `🔁 Flipped to ask · gen ${generation + 1}\n` +
      `Sold-side ladder: ${rungCount} rungs, ` +
      (flip.askPlan.mode === 'mirror'
        ? (flip.askPlan.anchoredBelowSpot
            ? `from the bid's floor (price is below it, so the ask starts there, not at spot)`
            : `from spot`) +
          ` up to where the bid opened — +${((flip.askPlan.ceilingRatio - 1) * 100).toFixed(0)}%`
        : `ceiling +${askWidthPercent}% from spot`) +
      `, weighted toward the top\n` +
      `Redeployed ${baseHuman.toFixed(6)} ${baseMeta.symbol} (bid was ${(flip.filled * 100).toFixed(0)}% filled)\n` +
      `Cost basis carried: ${formatUsd(basis)} — PnL stays continuous across the flip` +
      partial +
      failedNote +
      `\ntx: ${mint.txLink}`,
  );

  return { ok: true, message: 'flipped', newLadderId };
}

/** Give up on a parked flip after this many failed resumes — something is wrong, not slow. */
export const MAX_PENDING_FLIP_ATTEMPTS = 8;

/**
 * Finish a flip whose ask mint failed: mint the ladder and book it at the saved basis.
 *
 * Deliberately re-reads the wallet balance instead of trusting the parked amount. Between
 * the failure and the retry the user may have sold part of the bag, or a later close may
 * have added to it — minting the stale number would either revert on an insufficient
 * balance or sweep in tokens that are not part of this trade. The parked amount is the
 * ceiling; the wallet is the truth.
 */
export async function resumePendingFlip(params: {
  pending: PendingFlip;
  notify: (text: string) => Promise<void>;
}): Promise<FlipOutcome> {
  const { pending, notify } = params;
  const chainId = pending.chainId as SupportedChainId;
  const parked = BigInt(pending.baseAmountRaw);

  let available = 0n;
  try {
    available = await getTokenBalance(chainId, pending.baseToken as Address);
  } catch {
    available = 0n;
  }
  const amount = available < parked ? available : parked;

  const meta = await getTokenMeta(chainId, pending.baseToken as Address);
  if (amount <= 0n) {
    clearPendingFlip(pending.id);
    return {
      ok: false,
      message:
        `🗑 Dropped a pending flip: no ${meta.symbol} left in the wallet to redeploy. ` +
        `The bid ladder is already booked as closed, so PnL is correct as it stands.`,
    };
  }

  let mint: MintResult;
  try {
    mint = await mintAskLadder({
      chainId,
      poolAddress: pending.poolAddress,
      depositToken: pending.baseToken as Address,
      amount,
      widthPercent:
        pending.askResolvedWidthPercent ?? askUpsideToWidthPercent(pending.askWidthPercent),
      anchorTick: pending.askAnchorTick ?? undefined,
      protocol: pending.protocol,
      dex: pending.dex,
      poolKey: pending.poolKey as Parameters<typeof mintAskLadder>[0]['poolKey'],
      poolId: pending.poolId as `0x${string}` | undefined,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    markPendingFlipAttempt(pending.id, msg);
    const attempts = pending.attempts + 1;
    if (attempts >= MAX_PENDING_FLIP_ATTEMPTS) {
      clearPendingFlip(pending.id);
      return {
        ok: false,
        message:
          `❌ Giving up on the pending ask mint after ${attempts} attempts.\n` +
          `${msg.slice(0, 300)}\n` +
          `Your ${meta.symbol} is in the wallet — paste the CA to redeploy manually, ` +
          `or /tokens to sell.`,
      };
    }
    return {
      ok: false,
      message: `⚠️ Ask retry ${attempts}/${MAX_PENDING_FLIP_ATTEMPTS} failed: ${msg.slice(0, 200)}`,
    };
  }

  // Basis is prorated when the wallet holds less than was parked, so a partially sold bag
  // does not carry the full original cost into a smaller position.
  const basis =
    parked > 0n && amount < parked
      ? (pending.carriedBasisUsd * Number(amount)) / Number(parked)
      : pending.carriedBasisUsd;

  const { newLadderId, rungCount } = await bookAskLadder({
    chainId,
    mint,
    baseToken: pending.baseToken as Address,
    basisUsd: basis,
    flipGroupId: pending.flipGroupId,
    generation: pending.generation,
    dex: pending.dex,
    label: pending.label,
    tpSl: {
      enabled: pending.tpSlEnabled,
      tpPercent: pending.tpPercent,
      slPercent: pending.slPercent,
    },
  });

  recordFlip({
    chainId,
    flipGroupId: pending.flipGroupId,
    generation: pending.generation,
    fromLadderId: pending.fromLadderId,
    toLadderId: newLadderId,
    withdrawnUsd: pending.withdrawnUsd,
    feesUsd: pending.feesUsd,
    carriedBasisUsd: basis,
    baseAmountRaw: amount.toString(),
    baseToken: pending.baseToken,
    quoteLeftRaw: pending.quoteLeftRaw,
    quoteToken: pending.quoteToken,
    filled: pending.filled,
  });

  clearPendingFlip(pending.id);

  await notify(
    `🔁 Ask ladder recovered · gen ${pending.generation + 1}\n` +
      `${rungCount} rungs, ${pending.askWidthMode === 'mirror' ? 'retracing to the bid open' : `ceiling +${pending.askWidthPercent}%`}\n` +
      `Redeployed ${humanToFloat(amount, meta.decimals).toFixed(6)} ${meta.symbol}` +
      (amount < parked ? ` (wallet held less than parked — basis prorated)` : '') +
      `\nCost basis ${formatUsd(basis)} carried\n` +
      `tx: ${mint.txLink}`,
  );

  return { ok: true, message: 'resumed', newLadderId };
}

/** Resume every parked flip. Called by the watcher and by the Retry button. */
export async function resumeAllPendingFlips(
  notify: (text: string) => Promise<void>,
  chainId?: SupportedChainId | null,
): Promise<void> {
  for (const pending of listPendingFlips(chainId)) {
    try {
      const res = await resumePendingFlip({ pending, notify });
      // Only surface failures — a silent success already sends its own notification.
      if (!res.ok) await notify(res.message);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[flip] resume', pending.id, msg);
      markPendingFlipAttempt(pending.id, msg);
    }
  }
}

/** A parked flip by id, for the Retry button. */
export function findPendingFlip(id: string): PendingFlip | null {
  return getPendingFlip(id);
}
