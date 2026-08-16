import type { Address } from 'viem';
import { CHAINS, type DexId, type SupportedChainId } from '../config.js';
import {
  getLedgerEntries,
  type LadderSide,
  type TrackedPosition,
} from '../db/index.js';
import type { OnChainPosition } from './positions.js';
import { closeLadder, type CloseLadderResult } from './close.js';
import { getNativeBalance } from './wrap.js';
import { getTokenBalance, humanToFloat } from './tokens.js';
import { mintSingleSided, type MintResult } from './mint.js';
import type { V4PoolKey } from './v4.js';

const NATIVE_KEY = 'native';

/**
 * How far a bid ladder has been filled.
 *
 * A bid ladder starts as 100% quote and converts to base as price falls through each
 * rung. `filled` is the share of the deposited quote that has been spent, which is the
 * only honest way to say "the bid is done" — rung count is misleading because rung 0
 * holds the most capital and fills first.
 */
export type LadderFill = {
  /** deposit-token (quote) units still sitting in the ladder */
  quoteRemaining: bigint;
  /** other-token (base) units the ladder has acquired */
  baseAcquired: bigint;
  quoteToken: Address;
  baseToken: Address;
  quoteDecimals: number;
  baseDecimals: number;
  /** 0–1 share of the deposited quote that has been converted */
  filled: number;
  /** total deposited into the ladder, raw units of the deposit token */
  depositedRaw: bigint;
};

/**
 * Average price this ladder has traded at so far, in USD per unit of the *base* token —
 * i.e. the meme, on either side of the market.
 *
 * The two sides are not symmetric in units, so they cannot share one formula. A bid
 * ladder deposits quote and acquires base, so its average is an entry: quote spent per
 * base bought. An ask ladder deposits base and acquires quote, so its average is an exit:
 * quote received per base sold. Reusing the bid formula on an ask ladder divides USD of
 * meme by units of ETH and produces a number that means nothing.
 */
export function ladderAvgPriceUsd(params: {
  fill: LadderFill;
  side: LadderSide;
  /** USD price of the token the ladder deposited */
  depositPriceUsd: number;
  /** USD price of the token the ladder is acquiring */
  acquiredPriceUsd: number;
}): { label: 'avg entry' | 'avg exit'; usd: number } | null {
  const { fill, side, depositPriceUsd, acquiredPriceUsd } = params;
  const spent = fill.depositedRaw - fill.quoteRemaining;
  if (spent <= 0n || fill.baseAcquired <= 0n) return null;

  const spentHuman = humanToFloat(spent, fill.quoteDecimals);
  const acquiredHuman = humanToFloat(fill.baseAcquired, fill.baseDecimals);

  if (side === 'ask') {
    // deposited = base sold, acquired = quote received
    if (spentHuman <= 0) return null;
    return { label: 'avg exit', usd: (acquiredHuman * acquiredPriceUsd) / spentHuman };
  }
  if (acquiredHuman <= 0) return null;
  return { label: 'avg entry', usd: (spentHuman * depositPriceUsd) / acquiredHuman };
}

/** Total quote deposited into a ladder, in raw units, from the local ledger. */
function depositedQuoteRaw(chainId: SupportedChainId, tokenIds: string[]): bigint {
  let total = 0n;
  for (const id of tokenIds) {
    for (const e of getLedgerEntries(chainId, id, 'deposit')) {
      if (e.amountRaw) total += BigInt(e.amountRaw);
    }
  }
  return total;
}

/**
 * The token a ladder was funded with. Read from the ledger rather than guessed from the
 * pair, because an ask ladder is funded with the meme side — the "quote" of a ladder is
 * simply whatever it deposited.
 */
export function ladderDepositToken(
  chainId: SupportedChainId,
  tokenIds: string[],
): Address | null {
  for (const id of tokenIds) {
    for (const e of getLedgerEntries(chainId, id, 'deposit')) {
      if (e.tokenAddress) return e.tokenAddress as Address;
    }
  }
  return null;
}

/**
 * Fill state of a ladder from its live on-chain legs.
 *
 * Single-sided positions hold only the deposit token until price crosses into them, so
 * summing both sides across rungs gives the conversion directly — no swap history needed.
 */
export function computeLadderFill(
  chainId: SupportedChainId,
  members: OnChainPosition[],
  tokenIds: string[],
): LadderFill | null {
  if (members.length === 0) return null;
  const deposit = ladderDepositToken(chainId, tokenIds);
  if (!deposit) return null;

  const head = members[0];
  const wrapped = CHAINS[chainId].wrapped.toLowerCase();
  const dep = deposit.toLowerCase();
  // Native-currency v4 pools report the wrapped address on the position.
  const depositIsToken0 =
    head.token0.toLowerCase() === dep ||
    (dep === wrapped && head.token0.toLowerCase() === wrapped);

  let quoteRemaining = 0n;
  let baseAcquired = 0n;
  for (const m of members) {
    quoteRemaining += depositIsToken0 ? m.amount0 : m.amount1;
    baseAcquired += depositIsToken0 ? m.amount1 : m.amount0;
  }

  const deposited = depositedQuoteRaw(chainId, tokenIds);
  // Fees accrue in both tokens and inflate the remaining side slightly; clamp rather
  // than reporting a negative fill.
  const filled =
    deposited > 0n
      ? Math.min(1, Math.max(0, 1 - Number(quoteRemaining) / Number(deposited)))
      : 0;

  return {
    quoteRemaining,
    baseAcquired,
    quoteToken: depositIsToken0 ? head.token0 : head.token1,
    baseToken: depositIsToken0 ? head.token1 : head.token0,
    quoteDecimals: depositIsToken0 ? head.decimals0 : head.decimals1,
    baseDecimals: depositIsToken0 ? head.decimals1 : head.decimals0,
    filled,
    depositedRaw: deposited,
  };
}

/**
 * Convert a literal upside target into the width `computeSingleSidedRange` expects.
 *
 * That function derives its span from `ticksForPriceRatio(1 − width/100)` — the tick
 * distance of a *downward* move — and the token0 branch applies that same distance
 * upward. So the span is symmetric in ticks, not in price: a 30% width lands the ceiling
 * at 1/0.70 = +42.9%, and 50% at +100%. Below market it reads literally (−30%), above it
 * does not.
 *
 * On the ask side the number is a sell target, so it has to mean what it says. Solving
 * 1/(1 − w/100) = 1 + upside/100 gives the width that puts the ceiling exactly there:
 *
 *   ask 30% → width 23.08 → ceiling +30%
 *   ask 50% → width 33.33 → ceiling +50%
 *
 * The bid path is deliberately left alone — it is already literal, and changing it would
 * silently move every existing user's range.
 */
export function askUpsideToWidthPercent(upsidePercent: number): number {
  const up = 1 + upsidePercent / 100;
  if (!(up > 1)) return upsidePercent;
  const w = (1 - 1 / up) * 100;
  // computeSingleSidedRange rejects >= 100; an upside beyond ~10x saturates near it.
  return Math.min(99, Math.max(0.1, w));
}

/**
 * Where the ask ladder starts and where it ends, derived from the bid it replaces.
 *
 * The sell ladder is the bid's path in reverse, so both edges come from the bid:
 *
 * **Start at the deeper of {current price, the bid's floor}.** If price traded through
 * the bottom of the bid, the ask starts at that floor rather than at spot — selling up
 * from a flush low would lock in the drawdown the ladder just absorbed. If the flip
 * happens with price still inside the ladder (a half-filled flip the user chose to take),
 * the floor is behind us and the start is simply spot. One max/min covers both: take
 * whichever tick sits further in the ask's direction. It also self-corrects when price
 * moves between the close and the mint.
 *
 * **End at the bid's top — where the bid was opened.** That is the price the position is
 * trying to get back to, so it is the ceiling regardless of how far down the fill got.
 * The span is therefore whatever retrace remains, not a fixed percentage:
 *
 *   1M→500k bid, filled to 450k   →  ask 500k → 1M   (the whole range; a 50% bid does
 *                                                     need a 100% ask to undo it)
 *   1M→500k bid, flipped at 700k  →  ask 700k → 1M   (+43%, the retrace that is left)
 *
 * Only when the bid is fully filled do "span the same ticks" and "reach the bid's top"
 * coincide. Half-filled, spanning the full width would put the ceiling at 1.4M — above
 * where the trade started, selling the last rungs into a price the position never needs.
 *
 * If price is already above the bid's top there is no retrace left to define a range, so
 * the caller's fixed width takes over (see resolveAskRange).
 *
 * Tick direction depends on token order, so nothing here assumes the meme is token0: the
 * ask always runs in the direction where the deposited base gains value.
 */
export function deriveAskRange(params: {
  /** live pool tick at mint time */
  currentTick: number;
  /** the bid ladder's rungs, as tracked (tickLower/tickUpper per rung) */
  bidRungs: { tickLower: number | null; tickUpper: number | null }[];
  /** true if the ask deposits token0 — i.e. the ask range runs to higher ticks */
  askIsToken0: boolean;
}): { anchorTick: number; widthPercent: number; spanTicks: number } | null {
  const bounds = params.bidRungs.filter(
    (r) => r.tickLower != null && r.tickUpper != null,
  ) as { tickLower: number; tickUpper: number }[];
  if (bounds.length === 0) return null;

  const up = params.askIsToken0;
  // The bid's floor is furthest in the bid's direction; its top is where it was opened.
  const bidFloor = up
    ? Math.min(...bounds.map((r) => r.tickLower))
    : Math.max(...bounds.map((r) => r.tickUpper));
  const bidTop = up
    ? Math.max(...bounds.map((r) => r.tickUpper))
    : Math.min(...bounds.map((r) => r.tickLower));

  const anchorTick = up
    ? Math.max(params.currentTick, bidFloor)
    : Math.min(params.currentTick, bidFloor);

  // Retrace left between here and where the bid started. Non-positive means price is at
  // or above the bid's top — nothing left to retrace, so let the fixed width decide.
  const spanTicks = up ? bidTop - anchorTick : anchorTick - bidTop;
  if (!(spanTicks > 0)) return null;

  // computeSingleSidedRange derives its span from ticksForPriceRatio(1 − w/100), so invert
  // that to ask for an exact tick count instead of a percentage.
  const widthPercent = Math.min(
    99,
    Math.max(0.1, (1 - Math.pow(1.0001, -spanTicks)) * 100),
  );

  return { anchorTick, widthPercent, spanTicks };
}

/** Attempts and backoff for the ask mint. The bid is already closed by this point. */
export const ASK_MINT_ATTEMPTS = 3;
const ASK_MINT_BACKOFF_MS = [2_000, 5_000];

/**
 * Mint the ask ladder, retrying on failure.
 *
 * Worth retrying because the common failures here are transient and self-correcting: the
 * pool tick moves between the close and the mint so a rung lands in range, an RPC times
 * out, or the nonce lags right after a burst of close transactions. `mintV4SingleSided`
 * re-reads the tick and rebuilds every rung on each call, so a retry is a fresh attempt
 * at current price rather than a replay of a stale range.
 *
 * Shared by the flip itself and by the resume path, so a retry from a button takes the
 * same route as the original.
 */
export async function mintAskLadder(params: {
  chainId: SupportedChainId;
  poolAddress: string;
  depositToken: Address;
  amount: bigint;
  /** already-resolved range width, in computeSingleSidedRange's terms */
  widthPercent: number;
  /** start the range here instead of spot; clamped toward market at mint time */
  anchorTick?: number;
  protocol: 'v3' | 'v4';
  dex: DexId;
  poolKey?: V4PoolKey;
  poolId?: `0x${string}`;
}): Promise<MintResult> {
  const { widthPercent } = params;
  let last: unknown;

  for (let attempt = 0; attempt < ASK_MINT_ATTEMPTS; attempt += 1) {
    try {
      return await mintSingleSided({
        chainId: params.chainId,
        poolAddress: params.poolAddress,
        depositToken: params.depositToken,
        // Ignored — depositAmountRaw wins — but the signature requires them.
        balancePercent: 100,
        sizeMode: 'percent',
        fixedAmountHuman: 0,
        depositAmountRaw: params.amount,
        widthPercent,
        rangeAnchorTick: params.anchorTick,
        strategy: 'bidask',
        protocol: params.protocol,
        dex: params.dex,
        poolKey: params.poolKey,
        poolId: params.poolId,
      });
    } catch (e) {
      last = e;
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(
        `[flip] ask mint attempt ${attempt + 1}/${ASK_MINT_ATTEMPTS} failed: ${msg.slice(0, 200)}`,
      );
      const wait = ASK_MINT_BACKOFF_MS[attempt];
      if (wait != null) await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** How the ask ladder's range is chosen. */
export type AskWidthMode = 'mirror' | 'fixed';

export type AskRangePlan = {
  /** resolved width in computeSingleSidedRange's terms */
  widthPercent: number;
  /** tick the range starts from, or undefined to start at spot */
  anchorTick?: number;
  mode: AskWidthMode;
  /** true when the anchor sits away from spot (price traded below the bid's floor) */
  anchoredBelowSpot: boolean;
  /** upside from the anchor to the ceiling, as a price ratio (1.5 = +50%) */
  ceilingRatio: number;
  /** mirror was asked for but there was no retrace left, so the fixed width applied */
  fellBackToFixed: boolean;
};

/**
 * Resolve the ask ladder's range, falling back to a literal upside when the bid's ticks
 * are unusable (an imported position with no recorded range, say).
 */
export function resolveAskRange(params: {
  mode: AskWidthMode;
  askWidthPercent: number;
  currentTick: number;
  bidRungs: { tickLower: number | null; tickUpper: number | null }[];
  askIsToken0: boolean;
}): AskRangePlan {
  if (params.mode === 'mirror') {
    const derived = deriveAskRange({
      currentTick: params.currentTick,
      bidRungs: params.bidRungs,
      askIsToken0: params.askIsToken0,
    });
    if (derived) {
      return {
        widthPercent: derived.widthPercent,
        anchorTick: derived.anchorTick,
        mode: 'mirror',
        anchoredBelowSpot: derived.anchorTick !== params.currentTick,
        ceilingRatio: 1 / (1 - derived.widthPercent / 100),
        fellBackToFixed: false,
      };
    }
  }
  return {
    widthPercent: askUpsideToWidthPercent(params.askWidthPercent),
    mode: 'fixed',
    anchoredBelowSpot: false,
    ceilingRatio: 1 + params.askWidthPercent / 100,
    // Price is already at or above where the bid opened: the trade is whole, there is no
    // retrace to define a ceiling, and the fixed width is the only sensible target left.
    fellBackToFixed: params.mode === 'mirror',
  };
}

export type FlipResult = {
  close: CloseLadderResult;
  mint: MintResult;
  /** the range the ask ladder was built with */
  askPlan: AskRangePlan;
  /** base units actually redeployed into the ask ladder */
  baseDeployed: bigint;
  /** quote returned to the wallet because the bid was only partly filled */
  quoteReturned: bigint;
  baseToken: Address;
  quoteToken: Address;
  baseDecimals: number;
  quoteDecimals: number;
  filled: number;
};

/** Thrown when the bid closed but the ask mint did not — the bag is in the wallet. */
export class FlipMintError extends Error {
  constructor(
    message: string,
    readonly close: CloseLadderResult,
    readonly baseRecovered: bigint,
    readonly baseToken: Address,
    readonly baseDecimals: number,
  ) {
    super(message);
    this.name = 'FlipMintError';
  }
}

/**
 * Flip a bid ladder to the ask side: close every rung, then redeploy the base tokens it
 * bought as a new bid-ask ladder above market, weighted toward the top.
 *
 * The shape is the same solver, mirrored. `computeLadder` works in a coordinate where
 * deposit is linear on either side of spot, so depositing the base above market produces
 * the exact mirror of the buy ladder: thin near spot, deepest at the far edge. On the ask
 * side that means selling little into the first bounce and heavily into a real rip.
 *
 * Partial fills are allowed on purpose — the user decides when to flip. Whatever quote is
 * left over goes back to the wallet rather than into the ask ladder; mixing sides would
 * need two positions and is not what a flip means.
 *
 * The close deliberately bypasses the usual auto-swap-to-ETH on exit: that would sell the
 * bag we are about to redeploy.
 */
export async function flipLadderToAsk(params: {
  chainId: SupportedChainId;
  ladderId: string;
  rungs: TrackedPosition[];
  members: OnChainPosition[];
  protocol: 'v3' | 'v4';
  dex: DexId;
  /**
   * 'mirror' retraces the bid: same tick span, anchored at the bid's floor (a 50% bid
   * becomes a 100% ask). 'fixed' uses askWidthPercent as a literal upside from spot.
   */
  askWidthMode: AskWidthMode;
  /** literal upside % above the anchor, used when askWidthMode is 'fixed' */
  askWidthPercent: number;
  poolKey?: V4PoolKey;
  poolId?: `0x${string}`;
  poolAddress: string;
}): Promise<FlipResult> {
  const { chainId, ladderId, rungs, members, protocol, dex, askWidthPercent } = params;

  if (protocol !== 'v4') {
    throw new Error('Flip is v4-only — v3/PancakeSwap ladders have no ask path yet');
  }

  const tokenIds = rungs.map((r) => r.tokenId);
  const fill = computeLadderFill(chainId, members, tokenIds);
  if (!fill) throw new Error('Could not read ladder fill state — refresh /list and retry');
  if (fill.baseAcquired <= 0n) {
    throw new Error(
      'Nothing to flip: this ladder has not bought any tokens yet. ' +
        'Price has to trade into the ladder before there is a bag to sell.',
    );
  }

  // Snapshot both sides so the redeploy uses the real wallet delta, not the estimate.
  const before = new Map<string, bigint>();
  const snapshot = async (addr: Address) => {
    const key = addr.toLowerCase();
    try {
      before.set(key, await getTokenBalance(chainId, addr));
    } catch {
      before.set(key, 0n);
    }
  };
  await snapshot(fill.baseToken);
  await snapshot(fill.quoteToken);
  try {
    before.set(NATIVE_KEY, await getNativeBalance(chainId));
  } catch {
    /* native delta is a bonus, not a requirement */
  }

  const close = await closeLadder(
    chainId,
    ladderId,
    rungs.map((r) => ({ tokenId: BigInt(r.tokenId), protocol, dex })),
  );
  if (close.closed.length === 0) {
    throw new Error(
      `Flip aborted — no rung closed: ` +
        close.failed.map((f) => `#${f.tokenId} (${f.error})`).join('; '),
    );
  }

  const recovered = async (addr: Address): Promise<bigint> => {
    const key = addr.toLowerCase();
    let after = 0n;
    try {
      after = await getTokenBalance(chainId, addr);
    } catch {
      after = 0n;
    }
    const prev = before.get(key) ?? 0n;
    let delta = after > prev ? after - prev : 0n;
    // v4 native pools settle the wrapped side as ETH/BNB.
    if (key === CHAINS[chainId].wrapped.toLowerCase() && before.has(NATIVE_KEY)) {
      try {
        const afterNat = await getNativeBalance(chainId);
        const prevNat = before.get(NATIVE_KEY) ?? 0n;
        if (afterNat > prevNat) delta += afterNat - prevNat;
      } catch {
        /* ignore */
      }
    }
    return delta;
  };

  const baseRecovered = await recovered(fill.baseToken);
  const quoteReturned = await recovered(fill.quoteToken);

  if (baseRecovered <= 0n) {
    throw new FlipMintError(
      'Ladder closed but no base tokens landed in the wallet — nothing to redeploy',
      close,
      0n,
      fill.baseToken,
      fill.baseDecimals,
    );
  }

  console.log(
    `[flip] ${ladderId} closed ${close.closed.length}/${rungs.length} rungs · ` +
      `base=${humanToFloat(baseRecovered, fill.baseDecimals)} ` +
      `quote back=${humanToFloat(quoteReturned, fill.quoteDecimals)} ` +
      `filled=${(fill.filled * 100).toFixed(1)}%`,
  );

  const askPlan = resolveAskRange({
    mode: params.askWidthMode,
    askWidthPercent,
    currentTick: members[0].currentTick,
    bidRungs: rungs,
    // The ask deposits the base, so it runs toward higher ticks exactly when the base is
    // token0 — the opposite of the bid, which deposited the quote.
    askIsToken0: fill.baseToken.toLowerCase() === members[0].token0.toLowerCase(),
  });

  let mint: MintResult;
  try {
    mint = await mintAskLadder({
      chainId,
      poolAddress: params.poolAddress,
      depositToken: fill.baseToken,
      amount: baseRecovered,
      widthPercent: askPlan.widthPercent,
      anchorTick: askPlan.anchorTick,
      protocol,
      dex,
      poolKey: params.poolKey,
      poolId: params.poolId,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new FlipMintError(
      `Bid closed, ask mint failed: ${msg}`,
      close,
      baseRecovered,
      fill.baseToken,
      fill.baseDecimals,
    );
  }

  return {
    close,
    mint,
    askPlan,
    baseDeployed: baseRecovered,
    quoteReturned,
    baseToken: fill.baseToken,
    quoteToken: fill.quoteToken,
    baseDecimals: fill.baseDecimals,
    quoteDecimals: fill.quoteDecimals,
    filled: fill.filled,
  };
}

/**
 * Cost basis to carry into the ask ladder: what the redeployed bag actually cost, in USD.
 *
 *   basis = deposits so far − money that has actually left the position
 *
 * Booking the ask ladder's deposit at this number instead of at market value is what makes
 * a flip read as one continued trade: PnL stays `withdrawn + fees − deposited` end to end,
 * and the intermediate round trip nets out instead of resetting the entry price to spot.
 *
 * On a partial flip, the quote handed back to the wallet is real money out, so it reduces
 * the basis exactly like any other withdrawal.
 *
 * Fees are deliberately *not* subtracted. They are already recorded as `fee_claim` income
 * on the earlier generation; netting them off the basis too would count them twice.
 *
 * Worked example — deposit $1000, flip at 80% fill returning $200 of quote, $10 of fees,
 * ask ladder later exits for $1500 + $5 fees:
 *   carried basis            = 1000 − 200                = 800
 *   bid ladder PnL           = (200 + 800) + 10 − 1000   = +10   (fees only)
 *   ask ladder PnL           = 1500 + 5 − 800            = +705
 *   lineage, internals net   = (200 + 1500) + 15 − 1000  = +715  = 10 + 705 ✓
 */
export function carriedBasisUsd(params: {
  priorDepositsUsd: number;
  /** withdrawals already taken out of the position before this flip */
  priorWithdrawalsUsd: number;
  /** USD value of quote returned to the wallet by this flip (partial fill) */
  quoteReturnedUsd: number;
}): number {
  const basis =
    params.priorDepositsUsd - params.priorWithdrawalsUsd - params.quoteReturnedUsd;
  // A position can legitimately carry a basis at or below zero once it has returned more
  // than it cost. Clamping would silently gift the difference to the next generation, so
  // keep the sign and let PnL speak for itself.
  return Number.isFinite(basis) ? basis : 0;
}

/** Side label for a ladder generation. */
export function sideLabel(side: LadderSide): string {
  return side === 'ask' ? 'ask' : 'bid';
}
