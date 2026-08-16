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
} from '../db/index.js';
import { listPositionsFast } from '../chain/positions.js';
import { getTokenMeta, humanToFloat } from '../chain/tokens.js';
import { formatUsd, getTokenPriceUsd } from '../price/dexscreener.js';
import { carriedBasisUsd, flipLadderToAsk, FlipMintError } from '../chain/flip.js';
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

export type FlipOutcome = {
  ok: boolean;
  message: string;
  newLadderId?: string;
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
  askWidthPercent: number;
  notify: (text: string) => Promise<void>;
}): Promise<FlipOutcome> {
  const { chainId, tokenId, protocol, dex, askWidthPercent, notify } = params;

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
      askWidthPercent,
      poolKey: head.poolKey,
      poolId: head.poolId,
      poolAddress: String(head.poolAddress ?? head.poolId ?? ''),
    });
  } catch (e) {
    if (e instanceof FlipMintError) {
      // The bid is closed and the bag is sitting in the wallet. Book the close honestly as
      // a real exit so PnL is not left dangling, and tell the user exactly what they hold.
      for (const c of e.close.closed) {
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
      const human = humanToFloat(e.baseRecovered, e.baseDecimals);
      return {
        ok: false,
        message:
          `⚠️ Flip half-done: the bid ladder is closed but the ask mint failed.\n` +
          `${e.message}\n\n` +
          `You hold ~${human.toFixed(6)} of the token in the wallet — nothing is stuck ` +
          `on-chain. Paste the CA to redeploy, or /tokens to sell.`,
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
  const baseMeta = await getTokenMeta(chainId, flip.baseToken);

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
      dex: mint.dex ?? dex,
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
      tokenAddress: flip.baseToken,
      amountRaw: leg.amount.toString(),
      amountHuman: humanToFloat(leg.amount, baseMeta.decimals),
      usd: basis * share,
      txHash: mint.hash,
      internal: true,
    });
    const label = rungs[0]?.label;
    if (label) setPositionLabel(chainId, leg.tokenId.toString(), label);
  }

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

  // Carry TP/SL enrollment: the watcher keys on ladder units, and a flip that silently
  // unenrolled would leave the new position unwatched.
  const priorTpSl = getPositionTpSl(chainId, rungs[0].tokenId);
  if (priorTpSl?.tpSlEnabled) {
    setPositionTpSl(chainId, legs[0].tokenId.toString(), {
      enabled: true,
      tpPercent: priorTpSl.tpPercent,
      slPercent: priorTpSl.slPercent,
    });
  }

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
      `Sold-side ladder: ${legs.length} rungs, ${askWidthPercent}% above market, ` +
      `weighted toward the top\n` +
      `Redeployed ${baseHuman.toFixed(6)} ${baseMeta.symbol} (bid was ${(flip.filled * 100).toFixed(0)}% filled)\n` +
      `Cost basis carried: ${formatUsd(basis)} — PnL stays continuous across the flip` +
      partial +
      failedNote +
      `\ntx: ${mint.txLink}`,
  );

  return { ok: true, message: 'flipped', newLadderId };
}
