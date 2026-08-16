import { assertOutOfRange, computeSingleSidedRange } from './ticks.js';

/** Liquidity shape for a mint. 'spot' = one uniform position (Uniswap's only native shape);
 *  'bidask' = stacked positions weighted toward the far edge, mirroring Meteora DLMM. */
export type LiquidityStrategy = 'spot' | 'bidask';

/** Number of stacked positions in a bid-ask ladder. Fixed: 5 reproduces Meteora's
 *  69-bin bid-ask to within 0.3%; 8 rungs improves avg entry by 0.13% for 60% more gas. */
export const LADDER_RUNGS = 5;

/** Depth tilt β: liquidity at the far edge is β× the depth at the near edge.
 *  Fixed at 8 — worth ~5% on avg entry, and the whole usable range of β is ~7%. */
export const LADDER_TILT = 8;

const HALF_LN_TICK = 0.5 * Math.log(1.0001);

/** Weight resolution used to split the deposit into bigint amounts. */
const WEIGHT_SCALE = 1_000_000;

export type LadderRung = {
  /** 0 = widest rung (spans the whole range), LADDER_RUNGS-1 = narrowest (far edge only) */
  index: number;
  tickLower: number;
  tickUpper: number;
  /** deposit-token amount for this rung */
  amount: bigint;
  /** price ratio vs spot at this rung's near edge (1.0 = at spot), in deposit-buying-power terms */
  nearRatio: number;
  /** price ratio vs spot at this rung's far edge — same for every rung (the ladder floor) */
  farRatio: number;
};

/**
 * Bid-ask ladder: N single-sided positions sharing a far edge, with near edges stepping
 * back toward spot, weighted so liquidity depth ramps linearly from 1 at spot to β at the floor.
 *
 * Uniswap can only express uniform liquidity across a range (Meteora's "Spot"), so the
 * bid-ask shape has to be built by superimposing several uniform positions.
 *
 * The math lives in a coordinate `c` that decreases away from spot and in which deposit
 * amount is linear — `c = √P` when depositing token1 (range below market), `c = 1/√P` when
 * depositing token0 (range above). That makes the two sides exact mirrors of each other.
 *
 * With `x = 1 − c` running 0 (spot) → X (floor), band i sits at `u_i = midpoint(x)/X`, so:
 *   depth   D_i = 1 + (β−1)·u_i
 *   rung    ℓ_i = D_i − D_{i−1}
 *   deposit A_i = ℓ_i · (X − x_{i−1})
 *
 * Note that deposit-per-rung *decreases* while spend-per-price-band *increases*: rung 0 spans
 * the whole range at the shallowest depth so it takes the most capital, while the last rung
 * covers only the far slice so a little capital makes it very deep there. Money = depth × width.
 */
export function computeLadder(params: {
  currentTick: number;
  tickSpacing: number;
  widthPercent: number;
  /** true if depositing token0 */
  depositIsToken0: boolean;
  depositAmount: bigint;
  /** % of price for near-edge buffer (default 0 = tightest legal gap) */
  edgeBufferPercent?: number;
  /** override rung count (tests only; production is always LADDER_RUNGS) */
  rungs?: number;
}): LadderRung[] {
  const {
    currentTick,
    tickSpacing,
    widthPercent,
    depositIsToken0,
    depositAmount,
    edgeBufferPercent = 0,
    rungs = LADDER_RUNGS,
  } = params;

  if (depositAmount <= 0n) throw new Error('depositAmount must be positive');
  if (rungs < 1) throw new Error('rungs must be >= 1');

  // One call gives us the full span, already snapped to spacing and clamped to MIN/MAX tick.
  const span = computeSingleSidedRange({
    currentTick,
    tickSpacing,
    widthPercent,
    depositIsToken0,
    edgeBufferPercent,
  });

  // Near edge = the side touching market; far edge = the ladder floor.
  const below = span.side === 'below';
  const nearTick = below ? span.tickUpper : span.tickLower;
  const farTick = below ? span.tickLower : span.tickUpper;

  const spanSteps = Math.abs(farTick - nearTick) / tickSpacing;
  const full = (amount: bigint): LadderRung[] => [
    {
      index: 0,
      tickLower: span.tickLower,
      tickUpper: span.tickUpper,
      amount,
      nearRatio: 1,
      farRatio: ratioAt(farTick, nearTick, below),
    },
  ];

  // Not enough tick spacings to split — degenerate to a single Spot position.
  if (spanSteps < rungs) return full(depositAmount);

  // Band boundaries, evenly spaced in tick space and strictly monotonic.
  // b[0] = near edge, b[rungs] = far edge. Rung i spans [far edge, b[i]].
  const dir = below ? -1 : 1;
  const steps: number[] = [];
  for (let k = 0; k <= rungs; k += 1) {
    const raw = Math.round((k * spanSteps) / rungs);
    steps.push(k === 0 ? 0 : Math.max(raw, steps[k - 1] + 1));
  }
  steps[rungs] = spanSteps;
  const boundaries = steps.map((s) => nearTick + dir * s * tickSpacing);

  // c decreases away from spot; c(nearTick) = 1 by construction, so no overflow at extreme ticks.
  const c = (tick: number): number => Math.exp(dir * -HALF_LN_TICK * (tick - nearTick));
  const x = boundaries.map((tick) => 1 - c(tick));
  const X = x[rungs];

  // Linear depth ramp evaluated at band midpoints → per-rung liquidity → per-rung deposit.
  const beta = LADDER_TILT;
  const weights: number[] = [];
  let prevDepth = 0;
  for (let i = 0; i < rungs; i += 1) {
    const u = (x[i] + x[i + 1]) / (2 * X);
    const depth = 1 + (beta - 1) * u;
    weights.push((depth - prevDepth) * (X - x[i]));
    prevDepth = depth;
  }

  const totalWeight = weights.reduce((a, b) => a + b, 0);
  if (!(totalWeight > 0) || !Number.isFinite(totalWeight)) return full(depositAmount);

  // Split the deposit by weight, then hand the rounding remainder to rung 0 so the
  // rung amounts sum to depositAmount exactly.
  const scaled = weights.map((w) => BigInt(Math.max(0, Math.round((w / totalWeight) * WEIGHT_SCALE))));
  const scaledTotal = scaled.reduce((a, b) => a + b, 0n);
  if (scaledTotal <= 0n) return full(depositAmount);

  const amounts = scaled.map((w) => (depositAmount * w) / scaledTotal);
  const assigned = amounts.reduce((a, b) => a + b, 0n);
  amounts[0] += depositAmount - assigned;

  const farRatio = ratioAt(farTick, nearTick, below);
  const out: LadderRung[] = [];
  for (let i = 0; i < rungs; i += 1) {
    // Dust rung — fold it back into the widest rung rather than minting an empty position.
    if (amounts[i] <= 0n) {
      amounts[0] += amounts[i];
      continue;
    }
    const boundary = boundaries[i];
    const tickLower = below ? farTick : boundary;
    const tickUpper = below ? boundary : farTick;
    assertOutOfRange({ currentTick, tickLower, tickUpper, depositIsToken0 });
    out.push({
      index: i,
      tickLower,
      tickUpper,
      amount: amounts[i],
      nearRatio: ratioAt(boundary, nearTick, below),
      farRatio,
    });
  }

  return out.length > 0 ? out : full(depositAmount);
}

/**
 * Price ratio vs the near edge, in deposit-buying-power terms: 1.0 at spot falling toward
 * (1 − widthPercent/100) at the floor, for either side of the market.
 */
function ratioAt(tick: number, nearTick: number, below: boolean): number {
  return Math.exp((below ? 1 : -1) * 2 * HALF_LN_TICK * (tick - nearTick));
}
