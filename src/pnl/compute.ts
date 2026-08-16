import type { Address } from 'viem';
import { CHAINS, SUPPORTED_CHAIN_IDS, type SupportedChainId } from '../config.js';
import {
  getLedgerEntries,
  groupByLadder,
  listTrackedPositions,
  sumAllLedger,
  sumLedger,
  type TrackedPosition,
} from '../db/index.js';
import type { OnChainPosition } from '../chain/positions.js';
import { formatUsd, getTokenPriceUsd } from '../price/dexscreener.js';

export type PositionPnl = {
  tokenId: string;
  depositsUsd: number;
  withdrawalsUsd: number;
  feesClaimedUsd: number;
  currentValueUsd: number;
  unclaimedFeesUsd: number;
  /** current + unclaimed + withdrawals + fees_claimed - deposits */
  pnlUsd: number;
  pnlPct: number | null;
};

/**
 * Reprice deposit rows using amount_human * live token price when available.
 * Fixes historical bad USD (e.g. WETH priced as meme via DexScreener quote bug).
 *
 * Two exceptions:
 * - `internal` rows are a flip's carried cost basis, deliberately booked at what the bag
 *   cost rather than what it is worth now. Repricing them at the live meme price would
 *   throw that basis away and reset the trade's entry to spot, which is the whole thing
 *   the flip accounting exists to prevent. Their stored USD is authoritative.
 * - `skipInternal` drops them entirely, for portfolio aggregates where the matching
 *   internal withdrawal on the previous generation is also excluded.
 */
async function repriceDepositsUsd(
  chainId: SupportedChainId,
  tokenId?: string,
  skipInternal = false,
): Promise<number> {
  const all = getLedgerEntries(chainId, tokenId, 'deposit');
  const entries = skipInternal ? all.filter((e) => !e.internal) : all;
  if (entries.length === 0) return 0;

  // Unique tokens → one price fetch each (parallel), then sum
  const needPrice = entries.filter(
    (e) => !e.internal && e.tokenAddress && e.amountHuman != null && e.amountHuman > 0,
  );
  const uniq = [
    ...new Set(needPrice.map((e) => (e.tokenAddress as string).toLowerCase())),
  ];
  const priceEntries = await Promise.all(
    uniq.map(async (addr) => {
      const px = await getTokenPriceUsd(chainId, addr as Address);
      return [addr, px] as const;
    }),
  );
  const priceBy = new Map(priceEntries);

  let total = 0;
  for (const e of entries) {
    if (!e.internal && e.tokenAddress && e.amountHuman != null && e.amountHuman > 0) {
      const px = priceBy.get(e.tokenAddress.toLowerCase());
      if (px != null && px > 0) {
        total += e.amountHuman * px;
        continue;
      }
    }
    total += e.usd || 0;
  }
  return total;
}

async function repriceAllDepositsUsd(chainId: SupportedChainId | null): Promise<number> {
  if (chainId != null) return repriceDepositsUsd(chainId, undefined, true);
  let total = 0;
  for (const id of SUPPORTED_CHAIN_IDS) {
    total += await repriceDepositsUsd(id, undefined, true);
  }
  return total;
}

export async function computePositionPnl(
  chainId: SupportedChainId,
  tokenId: string | bigint,
  live?: Pick<OnChainPosition, 'valueUsd' | 'unclaimedFeesUsd'> | null,
): Promise<PositionPnl> {
  const id = tokenId.toString();
  const depositsUsd = await repriceDepositsUsd(chainId, id);
  const withdrawalsUsd = sumLedger(chainId, id, 'withdrawal');
  const feesClaimedUsd = sumLedger(chainId, id, 'fee_claim');
  const currentValueUsd = live?.valueUsd ?? 0;
  const unclaimedFeesUsd = live?.unclaimedFeesUsd ?? 0;

  const pnlUsd =
    currentValueUsd + unclaimedFeesUsd + withdrawalsUsd + feesClaimedUsd - depositsUsd;

  let pnlPct: number | null = null;
  if (depositsUsd > 1e-6) {
    pnlPct = (pnlUsd / depositsUsd) * 100;
  }

  return {
    tokenId: id,
    depositsUsd,
    withdrawalsUsd,
    feesClaimedUsd,
    currentValueUsd,
    unclaimedFeesUsd,
    pnlUsd,
    pnlPct,
  };
}

export type LadderPnl = PositionPnl & {
  ladderId: string;
  rungs: number;
  /** rungs whose range the market has already crossed into or past */
  rungsFilled: number;
  /** share of the deposited quote that has been converted into the other token, 0–1 */
  deployed: number;
  /** average price paid per unit acquired, in USD; null until something is filled */
  avgEntryUsd: number | null;
};

/**
 * PnL for a bid-ask ladder as a single logical position.
 *
 * Per-rung PnL is meaningless mid-ladder — an untouched far rung reads ~0% while a filled
 * near rung reads deeply negative — so the six USD fields are summed and the percentage is
 * recomputed from the summed deposits. Never average per-rung percentages.
 *
 * `avgEntryUsd` and `deployed` are the numbers that actually describe a ladder, and they
 * belong together: average entry always looks bad early and improves as the ladder fills,
 * so it is misleading without the fill fraction beside it.
 */
export async function computeLadderPnl(
  chainId: SupportedChainId,
  ladderId: string,
  tokenIds: string[],
  live?: Map<string, Pick<OnChainPosition, 'valueUsd' | 'unclaimedFeesUsd'>> | null,
  fill?: {
    /** deposit-token units still held across all rungs */
    quoteRemaining: number;
    /** other-token units acquired across all rungs */
    baseAcquired: number;
    /** USD price of the deposit token */
    quotePriceUsd: number;
  } | null,
): Promise<LadderPnl> {
  const parts = await Promise.all(
    tokenIds.map((id) => computePositionPnl(chainId, id, live?.get(id) ?? null)),
  );

  const sum = (pick: (p: PositionPnl) => number) => parts.reduce((a, p) => a + pick(p), 0);
  const depositsUsd = sum((p) => p.depositsUsd);
  const withdrawalsUsd = sum((p) => p.withdrawalsUsd);
  const feesClaimedUsd = sum((p) => p.feesClaimedUsd);
  const currentValueUsd = sum((p) => p.currentValueUsd);
  const unclaimedFeesUsd = sum((p) => p.unclaimedFeesUsd);
  const pnlUsd =
    currentValueUsd + unclaimedFeesUsd + withdrawalsUsd + feesClaimedUsd - depositsUsd;

  let deployed = 0;
  let avgEntryUsd: number | null = null;
  if (fill && fill.baseAcquired > 0) {
    const quoteSpentUsd = Math.max(0, depositsUsd - fill.quoteRemaining * fill.quotePriceUsd);
    if (depositsUsd > 1e-6) deployed = Math.min(1, quoteSpentUsd / depositsUsd);
    if (quoteSpentUsd > 0) avgEntryUsd = quoteSpentUsd / fill.baseAcquired;
  }

  return {
    tokenId: tokenIds[0] ?? ladderId,
    ladderId,
    rungs: tokenIds.length,
    rungsFilled: parts.filter((p) => p.currentValueUsd > 0).length,
    deployed,
    avgEntryUsd,
    depositsUsd,
    withdrawalsUsd,
    feesClaimedUsd,
    currentValueUsd,
    unclaimedFeesUsd,
    pnlUsd,
    pnlPct: depositsUsd > 1e-6 ? (pnlUsd / depositsUsd) * 100 : null,
  };
}

export function formatPnl(p: PositionPnl): string {
  const sign = p.pnlUsd >= 0 ? '+' : '';
  const pct =
    p.pnlPct != null ? ` (${p.pnlPct >= 0 ? '+' : ''}${p.pnlPct.toFixed(2)}%)` : '';
  return (
    `PnL ${sign}${formatUsd(p.pnlUsd)}${pct}\n` +
    `  dep ${formatUsd(p.depositsUsd)} | wd ${formatUsd(p.withdrawalsUsd)} | ` +
    `fees claimed ${formatUsd(p.feesClaimedUsd)}\n` +
    `  now ${formatUsd(p.currentValueUsd)} + unclaimed ${formatUsd(p.unclaimedFeesUsd)}`
  );
}

export async function portfolioSummary(
  chainId: SupportedChainId | null,
  liveTotalValue: number,
  liveUnclaimed: number,
): Promise<string> {
  const dep = await repriceAllDepositsUsd(chainId);
  const wd = sumAllLedger(chainId, 'withdrawal');
  const fees = sumAllLedger(chainId, 'fee_claim');
  const pnl = liveTotalValue + liveUnclaimed + wd + fees - dep;
  const sign = pnl >= 0 ? '+' : '';
  const pct = dep > 1e-6 ? ` (${((pnl / dep) * 100) >= 0 ? '+' : ''}${((pnl / dep) * 100).toFixed(2)}%)` : '';
  return (
    `Portfolio PnL ${sign}${formatUsd(pnl)}${pct}\n` +
    `deposits ${formatUsd(dep)} | withdrawals ${formatUsd(wd)} | fees claimed ${formatUsd(fees)}\n` +
    `open value ${formatUsd(liveTotalValue)} | unclaimed fees ${formatUsd(liveUnclaimed)}`
  );
}

/**
 * Compact duration: 4m · 1h6m · 2h33m · 1d3h.
 * Returns null when start is missing/invalid (caller skips the segment).
 */
export function formatDuration(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const totalSec = Math.floor(ms / 1000);
  // < 1s: treat as no meaningful duration
  if (totalSec < 1) return null;
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h < 48) return m > 0 ? `${h}h${m}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh > 0 ? `${d}d${rh}h` : `${d}d`;
}

/** Compact money for history lines (matches ◎2.656 / +◎0.1238 style). */
function fmtHistAmt(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const a = Math.abs(n);
  if (a >= 1000) return n.toFixed(1);
  if (a >= 100) return n.toFixed(2);
  if (a >= 1) return n.toFixed(3);
  if (a >= 0.01) return n.toFixed(4);
  return n.toFixed(4);
}

function quoteSymbolForPos(chainId: SupportedChainId, pos: TrackedPosition): string {
  const c = CHAINS[chainId];
  const wrapped = c.wrapped.toLowerCase();
  const t0 = pos.token0.toLowerCase();
  const t1 = pos.token1.toLowerCase();
  if (t0 === wrapped || t1 === wrapped) return c.nativeSymbol; // ETH / BNB
  if (c.usdg && (t0 === c.usdg.toLowerCase() || t1 === c.usdg.toLowerCase())) return 'USDG';
  if (c.usdt && (t0 === c.usdt.toLowerCase() || t1 === c.usdt.toLowerCase())) return 'USDT';
  if (c.usdc && (t0 === c.usdc.toLowerCase() || t1 === c.usdc.toLowerCase())) return 'USDC';
  return c.nativeSymbol;
}

function historyPairName(chainId: SupportedChainId, pos: TrackedPosition): string {
  const quote = quoteSymbolForPos(chainId, pos);
  const label = pos.label?.trim();
  if (label) {
    // Avoid double-append if label already looks like TOKEN/QUOTE
    if (label.includes('/')) return label;
    return `${label}/${quote}`;
  }
  return `pos/${quote}`;
}

/**
 * Per-position history from local DB ledger — compact one-liners, newest first.
 *
 * 🟢 #1918 blackfebu/ETH | 4m | $2.656 → +$0.0002 (+0.0%)
 * 🔴 #1917 febu/ETH | 2m | $2.700 → $-0.0000 (-0.0%)
 *
 * Duration omitted when open/close timestamps are missing.
 * Closed = realized (wd + fees − dep). Open can merge live mark when provided.
 */
export async function buildPositionHistory(params: {
  chainId: SupportedChainId;
  /** live on-chain positions for open mark-to-market */
  liveByTokenId?: Map<string, Pick<OnChainPosition, 'valueUsd' | 'unclaimedFeesUsd'>>;
  /** max rows (default 20) */
  limit?: number;
}): Promise<string> {
  const { chainId, liveByTokenId, limit = 20 } = params;
  // Group first, then limit — a bid-ask ladder is one row, not five.
  const groups = groupByLadder(listTrackedPositions(chainId, 'all')).slice(0, limit);
  if (!groups.length) {
    return 'No tracked positions yet. Mint & close via the bot to build history.';
  }

  const now = Date.now();
  const lines: string[] = [];

  for (const g of groups) {
    const pos = g.rungs[0];
    const marked = (p: TrackedPosition) => {
      const live = liveByTokenId?.get(p.tokenId) ?? null;
      if (p.status === 'open' && live != null) {
        return { valueUsd: live.valueUsd, unclaimedFeesUsd: live.unclaimedFeesUsd };
      }
      return p.status === 'closed' ? { valueUsd: 0, unclaimedFeesUsd: 0 } : null;
    };

    // Sum across rungs, then recompute the percentage from summed deposits.
    const parts = await Promise.all(
      g.rungs.map((r) => computePositionPnl(chainId, r.tokenId, marked(r))),
    );
    const depositsUsd = parts.reduce((a, x) => a + x.depositsUsd, 0);
    const pnlUsd = parts.reduce((a, x) => a + x.pnlUsd, 0);
    const pnl = {
      depositsUsd,
      pnlUsd,
      pnlPct: depositsUsd > 1e-6 ? (pnlUsd / depositsUsd) * 100 : null,
    };

    const emoji = pnl.pnlUsd >= 0 ? '🟢' : '🔴';
    const name = historyPairName(chainId, pos);

    let durMs: number | null = null;
    if (pos.openedAt > 0) {
      if (pos.status === 'closed' && pos.closedAt && pos.closedAt > pos.openedAt) {
        durMs = pos.closedAt - pos.openedAt;
      } else if (pos.status === 'open') {
        durMs = now - pos.openedAt;
      }
    }
    const dur = durMs != null ? formatDuration(durMs) : null;

    const depStr = `$${fmtHistAmt(pnl.depositsUsd)}`;
    const pnlBody = `$${fmtHistAmt(pnl.pnlUsd)}`;
    const pnlStr = pnl.pnlUsd >= 0 ? `+${pnlBody}` : pnlBody; // negatives already have -
    const pct =
      pnl.pnlPct != null
        ? ` (${pnl.pnlPct >= 0 ? '+' : ''}${pnl.pnlPct.toFixed(1)}%)`
        : '';

    // 🟢 #id name | 4m | $dep → +$pnl (+x%)   — skip duration segment if none
    const mid = dur ? ` | ${dur} | ` : ` | `;
    // Ladders show their side and generation: a flipped trade produces two rows for one
    // continued position, and "🪜×5 ask g2" is what tells them apart.
    const gen = pos.generation > 0 ? ` g${pos.generation + 1}` : '';
    const tag = g.ladderId
      ? `🪜×${g.rungs.length} ${pos.side === 'ask' ? '📈ask' : '📉bid'}${gen}`
      : `#${pos.tokenId}`;
    lines.push(`${emoji} ${tag} ${name}${mid}${depStr} → ${pnlStr}${pct}`);
  }

  return lines.join('\n');
}
