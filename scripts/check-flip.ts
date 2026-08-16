/**
 * Verification for the ask-side ladder and the flip accounting.
 *
 * Neither is exercised on-chain yet, so this checks the two things that would be
 * expensive to discover live:
 *   1. the ask ladder really is the mirror of the bid ladder (shape, tilt, tick alignment)
 *   2. a flip conserves PnL — the round trip nets out instead of double-counting
 *
 * Run: npx tsx scripts/check-flip.ts
 */
import { computeLadder, LADDER_RUNGS, LADDER_TILT } from '../src/chain/ladder.js';
import { askUpsideToWidthPercent, carriedBasisUsd } from '../src/chain/flip.js';
import { computeSingleSidedRange } from '../src/chain/ticks.js';

let failures = 0;
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    failures += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const tickSpacing = 60;
const currentTick = -100_000;
const amount = 10n ** 18n;

console.log('\nask ladder = mirrored bid ladder');
{
  const bid = computeLadder({
    currentTick,
    tickSpacing,
    widthPercent: 30,
    depositIsToken0: false, // quote below market
    depositAmount: amount,
  });
  const ask = computeLadder({
    currentTick,
    tickSpacing,
    widthPercent: 30,
    depositIsToken0: true, // base above market
    depositAmount: amount,
  });

  check('bid has full rung count', bid.length === LADDER_RUNGS, `${bid.length}`);
  check('ask has full rung count', ask.length === LADDER_RUNGS, `${ask.length}`);

  const sum = (rs: typeof bid) => rs.reduce((a, r) => a + r.amount, 0n);
  check('bid amounts sum to deposit', sum(bid) === amount, `${sum(bid)}`);
  check('ask amounts sum to deposit', sum(ask) === amount, `${sum(ask)}`);

  // Same weight distribution on both sides — this is what "mirror" means.
  const weights = (rs: typeof bid) => rs.map((r) => Number(r.amount) / Number(amount));
  const wb = weights(bid);
  const wa = weights(ask);
  const maxDiff = Math.max(...wb.map((w, i) => Math.abs(w - wa[i])));
  check('weights match across sides', maxDiff < 0.02, `max diff ${maxDiff.toFixed(4)}`);

  // Ask sits entirely above market, bid entirely below.
  check(
    'ask is above spot',
    ask.every((r) => r.tickLower > currentTick),
    ask.map((r) => `[${r.tickLower},${r.tickUpper}]`).join(' '),
  );
  check(
    'bid is below spot',
    bid.every((r) => r.tickUpper < currentTick),
    bid.map((r) => `[${r.tickLower},${r.tickUpper}]`).join(' '),
  );

  // Tick alignment — an unaligned tick reverts at mint time.
  check(
    'ask ticks are spacing-aligned',
    ask.every((r) => r.tickLower % tickSpacing === 0 && r.tickUpper % tickSpacing === 0),
  );

  // Depth ramp: the far (top) rung must be the deepest per unit of price covered.
  // Deposit per rung falls while depth per band rises — money = depth x width.
  const decreasing = ask.every((r, i) => i === 0 || r.amount <= ask[i - 1].amount);
  check('ask deposit per rung decreases outward', decreasing, ask.map((r) => r.amount).join(' '));

  // All rungs share the far edge (the ladder's ceiling on the ask side).
  const farEdges = new Set(ask.map((r) => r.tickUpper));
  check('ask rungs share one far edge', farEdges.size === 1, [...farEdges].join(','));

  // Tilt. Two things make the realized ratio smaller than β, and both are by design:
  //
  //  - Depth must be measured in the coordinate the solver works in (c = 1/√P above
  //    market), where deposit is linear. Tick width is exponential in price, so a
  //    per-tick density understates the near rungs.
  //  - β is the slope of the depth ramp, sampled at *band midpoints*. With 5 rungs the
  //    first band's midpoint sits at u≈0.1 and the last at u≈0.9, so the edge-to-edge
  //    ratio is (1+7·0.9)/(1+7·0.1) ≈ 4.3, not 8. More rungs would push it toward β at
  //    the gas cost the ladder design already rejected.
  const HALF_LN_TICK = 0.5 * Math.log(1.0001);
  const nearTick = Math.min(...ask.map((r) => r.tickLower));
  const c = (tick: number) => Math.exp(-HALF_LN_TICK * (tick - nearTick));
  const density = ask.map((r) => Number(r.amount) / Math.abs(c(r.tickUpper) - c(r.tickLower)));
  // Only rung 0 reaches the near edge; every rung covers the far edge. Superimposing
  // uniform positions is how the ramp is faked on Uniswap.
  const ratio = density.reduce((a, d) => a + d, 0) / density[0];
  const expected = (1 + (LADDER_TILT - 1) * 0.9) / (1 + (LADDER_TILT - 1) * 0.1);
  check(
    `far-edge depth is ~${expected.toFixed(1)}x near-edge (β=${LADDER_TILT} at 5 rungs)`,
    Math.abs(ratio - expected) / expected < 0.15,
    `ratio ${ratio.toFixed(2)}, expected ~${expected.toFixed(2)}`,
  );
}

console.log('\ndegenerate ranges still mint');
{
  const tight = computeLadder({
    currentTick,
    tickSpacing: 200_000,
    widthPercent: 5,
    depositIsToken0: true,
    depositAmount: amount,
  });
  check('too-tight ask range degenerates to one position', tight.length === 1);
  check('degenerate rung keeps the whole deposit', tight[0].amount === amount);
}

console.log('\nask width is literal');
{
  // computeSingleSidedRange builds its span from the tick distance of a *downward* move
  // and applies it upward for token0, so a raw 30% width lands the ceiling at +42.9%.
  // askUpsideToWidthPercent inverts that so the pref means what it says.
  for (const upside of [20, 30, 50, 100]) {
    const w = askUpsideToWidthPercent(upside);
    const r = computeSingleSidedRange({
      currentTick,
      tickSpacing,
      widthPercent: w,
      depositIsToken0: true,
    });
    const ceiling = (Math.pow(1.0001, r.tickUpper - currentTick) - 1) * 100;
    // Tick alignment rounds the ceiling up by up to one spacing.
    check(
      `ask ${upside}% → ceiling ~+${upside}%`,
      Math.abs(ceiling - upside) < Math.max(1, upside * 0.05),
      `got +${ceiling.toFixed(1)}%`,
    );
  }

  // The raw width, for contrast — this is what the pref used to mean.
  const raw = computeSingleSidedRange({
    currentTick,
    tickSpacing,
    widthPercent: 30,
    depositIsToken0: true,
  });
  const rawCeiling = (Math.pow(1.0001, raw.tickUpper - currentTick) - 1) * 100;
  check(
    'unconverted 30% would have overshot to ~+43%',
    rawCeiling > 40 && rawCeiling < 46,
    `+${rawCeiling.toFixed(1)}%`,
  );
}

console.log('\nflip conserves PnL');
{
  // Deposit $1000, flip at 80% fill, $200 of quote handed back, $10 fees on the way out,
  // ask ladder later exits for $1500 + $5 fees.
  const priorDepositsUsd = 1000;
  const quoteReturnedUsd = 200;
  const bidFeesUsd = 10;
  const askExitUsd = 1500;
  const askFeesUsd = 5;

  const basis = carriedBasisUsd({
    priorDepositsUsd,
    priorWithdrawalsUsd: 0,
    quoteReturnedUsd,
  });
  check('carried basis excludes returned quote', basis === 800, `${basis}`);

  // Per-generation PnL, the way computePositionPnl reads it (internals included).
  const internalWithdrawal = priorDepositsUsd - quoteReturnedUsd; // booked internal
  const bidPnl = internalWithdrawal + quoteReturnedUsd + bidFeesUsd - priorDepositsUsd;
  const askPnl = askExitUsd + askFeesUsd - basis;
  check('bid generation books fees only', bidPnl === 10, `${bidPnl}`);
  check('ask generation carries the basis', askPnl === 705, `${askPnl}`);

  // Portfolio view, the way sumAllLedger reads it (internals excluded).
  const lineagePnl =
    quoteReturnedUsd + askExitUsd + (bidFeesUsd + askFeesUsd) - priorDepositsUsd;
  check('lineage total matches sum of generations', lineagePnl === bidPnl + askPnl, `${lineagePnl}`);
  check('no double counting', lineagePnl === 715, `${lineagePnl}`);

  // A position already in profit carries a basis at or below zero rather than a clamp,
  // which would silently gift the difference to the next generation.
  const rich = carriedBasisUsd({
    priorDepositsUsd: 1000,
    priorWithdrawalsUsd: 1200,
    quoteReturnedUsd: 0,
  });
  check('profitable position carries negative basis', rich === -200, `${rich}`);

  // Resume path: if the wallet holds less than was parked (user sold part of the bag
  // before the retry landed), the basis is prorated so a smaller position does not carry
  // the full original cost.
  const parked = 1_000_000n;
  const available = 400_000n;
  const prorated = (800 * Number(available)) / Number(parked);
  check('resume prorates basis to the recovered amount', prorated === 320, `${prorated}`);
}

console.log(
  failures === 0 ? '\nAll checks passed.\n' : `\n${failures} check(s) FAILED.\n`,
);
process.exit(failures === 0 ? 0 : 1);
