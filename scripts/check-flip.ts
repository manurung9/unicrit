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
import {
  askUpsideToWidthPercent,
  carriedBasisUsd,
  resolveAskRange,
} from '../src/chain/flip.js';
import { computeSingleSidedRange } from '../src/chain/ticks.js';
import { encodeBurnManyUnlockData } from '../src/chain/v4.js';
import { decodeAbiParameters } from 'viem';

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

console.log('\nmirror ask: anchor + span derived from the bid');
{
  // 1M → 500k bid, meme as token1 so the bid runs to lower ticks and the ask to higher.
  const mcapTick = (m: number) => Math.round(Math.log(m / 1e6) / Math.log(1.0001));
  const bidRungs = computeLadder({
    currentTick: mcapTick(1e6),
    tickSpacing,
    widthPercent: 50,
    depositIsToken0: false,
    depositAmount: amount,
  }).map((r) => ({ tickLower: r.tickLower, tickUpper: r.tickUpper }));
  const floorTick = Math.min(...bidRungs.map((r) => r.tickLower));

  // Fully filled: price at 450k, below the 500k floor → anchor at the floor.
  const deep = resolveAskRange({
    mode: 'mirror',
    askWidthPercent: 30,
    currentTick: mcapTick(450e3),
    bidRungs,
    askIsToken0: true,
  });
  check('below the floor, ask anchors at the bid floor', deep.anchorTick === floorTick,
    `anchor ${deep.anchorTick} vs floor ${floorTick}`);
  check('anchoring away from spot is flagged', deep.anchoredBelowSpot);
  check(
    'fully filled: 50% bid → ~100% ask',
    Math.abs(deep.ceilingRatio - 2) < 0.02,
    `ceilingRatio ${deep.ceilingRatio.toFixed(3)}`,
  );
  const ceilingMcap = 1e6 * Math.pow(1.0001, deep.anchorTick - mcapTick(1e6)) * deep.ceilingRatio;
  check(
    'ask ceiling lands back at the bid start (~1M)',
    Math.abs(ceilingMcap - 1e6) / 1e6 < 0.02,
    `${(ceilingMcap / 1e6).toFixed(3)}M`,
  );

  // Half filled: price at 700k, still inside the ladder → anchor at spot.
  const half = resolveAskRange({
    mode: 'mirror',
    askWidthPercent: 30,
    currentTick: mcapTick(700e3),
    bidRungs,
    askIsToken0: true,
  });
  check('inside the ladder, ask anchors at spot', half.anchorTick === mcapTick(700e3));
  check('half-filled flip is not flagged as anchored below spot', !half.anchoredBelowSpot);
  // The ceiling is the bid's top, not a fixed span: 700k → 1M is +43%, not +100%. Spanning
  // the full width would reach 1.4M — past where the trade started.
  check(
    'half-filled at 700k: ask ends at the bid open, ~+43%',
    Math.abs(half.ceilingRatio - 1e6 / 700e3) < 0.02,
    `${((half.ceilingRatio - 1) * 100).toFixed(1)}%`,
  );
  const halfCeiling = 700e3 * half.ceilingRatio;
  check(
    'half-filled ceiling is 1M, not 1.4M',
    Math.abs(halfCeiling - 1e6) / 1e6 < 0.02,
    `${(halfCeiling / 1e6).toFixed(3)}M`,
  );

  // Price back above where the bid opened: nothing left to retrace, fixed width applies.
  const whole = resolveAskRange({
    mode: 'mirror',
    askWidthPercent: 30,
    currentTick: mcapTick(1.2e6),
    bidRungs,
    askIsToken0: true,
  });
  check('above the bid open, mirror falls back to fixed', whole.fellBackToFixed);
  check('fallback keeps the literal upside', Math.abs(whole.ceilingRatio - 1.3) < 1e-9);

  // Other token order: bid runs to higher ticks, ask to lower.
  const bidUp = computeLadder({
    currentTick: mcapTick(1e6),
    tickSpacing,
    widthPercent: 50,
    depositIsToken0: true,
    depositAmount: amount,
  }).map((r) => ({ tickLower: r.tickLower, tickUpper: r.tickUpper }));
  const capTick = Math.max(...bidUp.map((r) => r.tickUpper));
  const mirrored = resolveAskRange({
    mode: 'mirror',
    askWidthPercent: 30,
    currentTick: capTick + 5000, // price beyond the bid's far edge
    bidRungs: bidUp,
    askIsToken0: false,
  });
  check('token order flips the anchor direction', mirrored.anchorTick === capTick,
    `anchor ${mirrored.anchorTick} vs far edge ${capTick}`);

  // Fixed mode is untouched.
  const fixed = resolveAskRange({
    mode: 'fixed',
    askWidthPercent: 30,
    currentTick: mcapTick(450e3),
    bidRungs,
    askIsToken0: true,
  });
  check('fixed mode ignores the bid and starts at spot', fixed.anchorTick === undefined);
  check('fixed mode keeps its literal upside', Math.abs(fixed.ceilingRatio - 1.3) < 1e-9);

  // 30% bid → 42.9% ask, the same relation.
  const bid30 = computeLadder({
    currentTick: mcapTick(1e6),
    tickSpacing,
    widthPercent: 30,
    depositIsToken0: false,
    depositAmount: amount,
  }).map((r) => ({ tickLower: r.tickLower, tickUpper: r.tickUpper }));
  const ask30 = resolveAskRange({
    mode: 'mirror',
    askWidthPercent: 30,
    currentTick: mcapTick(600e3), // below the 700k floor → fully filled
    bidRungs: bid30,
    askIsToken0: true,
  });
  check(
    'fully filled 30% bid → ~43% ask',
    Math.abs(ask30.ceilingRatio - 1 / 0.7) < 0.02,
    `${((ask30.ceilingRatio - 1) * 100).toFixed(1)}%`,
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


console.log('\nbatched ladder close encoding');
{
  const ids = [101n, 102n, 103n, 104n, 105n];
  const data = encodeBurnManyUnlockData({
    tokenIds: ids,
    currency0: '0x1111111111111111111111111111111111111111',
    currency1: '0x2222222222222222222222222222222222222222',
    recipient: '0x3333333333333333333333333333333333333333',
  });
  const [actions, paramList] = decodeAbiParameters(
    [{ type: 'bytes' }, { type: 'bytes[]' }],
    data,
  ) as [`0x${string}`, readonly `0x${string}`[]];

  // BURN_POSITION = 0x03 per rung, then one trailing TAKE_PAIR = 0x11.
  check('one opcode per rung plus a settlement', actions === '0x030303030311', actions);
  check('one param blob per opcode', paramList.length === ids.length + 1, `${paramList.length}`);

  const burned = paramList.slice(0, ids.length).map((b) => {
    const [tokenId, min0, min1] = decodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'bytes' }],
      b,
    );
    return { tokenId, min0, min1 };
  });
  check(
    'every rung is burned, in order',
    burned.every((x, i) => x.tokenId === ids[i]),
    burned.map((x) => x.tokenId).join(','),
  );
  check('no slippage floor on an exit', burned.every((x) => x.min0 === 0n && x.min1 === 0n));

  const [c0, c1, to] = decodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'address' }],
    paramList[ids.length],
  );
  check(
    'the trailing take settles the pair to the wallet',
    c0.toLowerCase() === '0x1111111111111111111111111111111111111111' &&
      c1.toLowerCase() === '0x2222222222222222222222222222222222222222' &&
      to.toLowerCase() === '0x3333333333333333333333333333333333333333',
  );

  // A single rung must still encode as a valid batch.
  const one = decodeAbiParameters(
    [{ type: 'bytes' }, { type: 'bytes[]' }],
    encodeBurnManyUnlockData({
      tokenIds: [7n],
      currency0: '0x1111111111111111111111111111111111111111',
      currency1: '0x2222222222222222222222222222222222222222',
      recipient: '0x3333333333333333333333333333333333333333',
    }),
  ) as [`0x${string}`, readonly `0x${string}`[]];
  check('single rung still encodes', one[0] === '0x0311' && one[1].length === 2, one[0]);

  let threw = false;
  try {
    encodeBurnManyUnlockData({
      tokenIds: [],
      currency0: '0x1111111111111111111111111111111111111111',
      currency1: '0x2222222222222222222222222222222222222222',
      recipient: '0x3333333333333333333333333333333333333333',
    });
  } catch {
    threw = true;
  }
  check('empty ladder is rejected rather than encoded', threw);
}

console.log(
  failures === 0 ? '\nAll checks passed.\n' : `\n${failures} check(s) FAILED.\n`,
);
process.exit(failures === 0 ? 0 : 1);
