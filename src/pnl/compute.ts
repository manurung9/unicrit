import type { Address } from 'viem';
import type { SupportedChainId } from '../config.js';
import {
  getLedgerEntries,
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
 */
async function repriceDepositsUsd(
  chainId: SupportedChainId,
  tokenId?: string,
): Promise<number> {
  const entries = getLedgerEntries(chainId, tokenId, 'deposit');
  let total = 0;
  for (const e of entries) {
    if (e.tokenAddress && e.amountHuman != null && e.amountHuman > 0) {
      const px = await getTokenPriceUsd(chainId, e.tokenAddress as Address);
      if (px != null && px > 0) {
        total += e.amountHuman * px;
        continue;
      }
    }
    // fallback stored usd
    total += e.usd || 0;
  }
  return total;
}

async function repriceAllDepositsUsd(chainId: SupportedChainId | null): Promise<number> {
  if (chainId != null) return repriceDepositsUsd(chainId);
  const a = await repriceDepositsUsd(4663);
  const b = await repriceDepositsUsd(56);
  return a + b;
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

export type HistoryRow = {
  pos: TrackedPosition;
  pnl: PositionPnl;
  /** true when open mark includes live pool value */
  hasLiveMark: boolean;
};

function fmtAge(ts: number): string {
  const d = new Date(ts);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${mi}`;
}

function fmtPnlShort(p: PositionPnl): string {
  const sign = p.pnlUsd >= 0 ? '+' : '';
  const pct =
    p.pnlPct != null ? ` (${p.pnlPct >= 0 ? '+' : ''}${p.pnlPct.toFixed(1)}%)` : '';
  return `${sign}${formatUsd(p.pnlUsd)}${pct}`;
}

/**
 * Per-position history from local DB ledger.
 * Closed = realized (wd + fees − dep). Open can merge live mark when provided.
 */
export async function buildPositionHistory(params: {
  chainId: SupportedChainId;
  /** live on-chain positions for open mark-to-market */
  liveByTokenId?: Map<string, Pick<OnChainPosition, 'valueUsd' | 'unclaimedFeesUsd'>>;
  /** max rows in the body (newest first) */
  limit?: number;
}): Promise<string> {
  const { chainId, liveByTokenId, limit = 30 } = params;
  const tracked = listTrackedPositions(chainId, 'all');
  if (!tracked.length) {
    return (
      `History · no tracked positions in DB yet.\n` +
      `Mint and close through the bot to build ledger history.`
    );
  }

  const rows: HistoryRow[] = [];
  for (const pos of tracked) {
    const live = liveByTokenId?.get(pos.tokenId) ?? null;
    const hasLiveMark = pos.status === 'open' && live != null;
    const pnl = await computePositionPnl(
      chainId,
      pos.tokenId,
      hasLiveMark
        ? { valueUsd: live!.valueUsd, unclaimedFeesUsd: live!.unclaimedFeesUsd }
        : pos.status === 'closed'
          ? { valueUsd: 0, unclaimedFeesUsd: 0 }
          : null,
    );
    rows.push({ pos, pnl, hasLiveMark });
  }

  const closed = rows.filter((r) => r.pos.status === 'closed');
  const open = rows.filter((r) => r.pos.status === 'open');

  let realizedPnl = 0;
  let realizedDep = 0;
  for (const r of closed) {
    realizedPnl += r.pnl.pnlUsd;
    realizedDep += r.pnl.depositsUsd;
  }

  let openPnl = 0;
  let openDep = 0;
  for (const r of open) {
    openPnl += r.pnl.pnlUsd;
    openDep += r.pnl.depositsUsd;
  }

  const rSign = realizedPnl >= 0 ? '+' : '';
  const rPct =
    realizedDep > 1e-6
      ? ` (${((realizedPnl / realizedDep) * 100) >= 0 ? '+' : ''}${((realizedPnl / realizedDep) * 100).toFixed(1)}%)`
      : '';

  const lines: string[] = [];
  lines.push(`History · ledger PnL per position`);
  lines.push(
    `Realized (closed ${closed.length}): ${rSign}${formatUsd(realizedPnl)}${rPct}`,
  );
  if (open.length) {
    const oSign = openPnl >= 0 ? '+' : '';
    lines.push(
      `Open (${open.length}): ${oSign}${formatUsd(openPnl)}` +
        (liveByTokenId?.size ? ' · live mark' : ' · ledger only'),
    );
  }
  lines.push('');

  const show = rows.slice(0, limit);
  for (const r of show) {
    const { pos, pnl, hasLiveMark } = r;
    const name = pos.label?.trim() || `#${pos.tokenId}`;
    const ver = pos.protocol;
    const fee = `${(pos.fee / 10000).toFixed(2)}%`;
    const st = pos.status === 'closed' ? 'closed' : hasLiveMark ? 'open' : 'open*';
    const when =
      pos.status === 'closed' && pos.closedAt
        ? `${fmtAge(pos.openedAt)} → ${fmtAge(pos.closedAt)} UTC`
        : `opened ${fmtAge(pos.openedAt)} UTC`;

    lines.push(`${name} · ${ver} · ${fee} · ${st}`);
    lines.push(
      `  PnL ${fmtPnlShort(pnl)} · dep ${formatUsd(pnl.depositsUsd)} · out ${formatUsd(pnl.withdrawalsUsd)}` +
        (pnl.feesClaimedUsd > 1e-6 ? ` · fees ${formatUsd(pnl.feesClaimedUsd)}` : ''),
    );
    if (pos.status === 'open' && hasLiveMark) {
      lines.push(
        `  now ${formatUsd(pnl.currentValueUsd)}` +
          (pnl.unclaimedFeesUsd > 1e-6
            ? ` + uncl ${formatUsd(pnl.unclaimedFeesUsd)}`
            : ''),
      );
    }
    lines.push(`  ${when}`);
    lines.push('');
  }

  if (rows.length > limit) {
    lines.push(`… +${rows.length - limit} older (showing newest ${limit})`);
  }
  if (open.some((r) => !r.hasLiveMark)) {
    lines.push(`* open without live mark — PnL is ledger-only until /list prices it`);
  }

  let msg = lines.join('\n').trimEnd();
  if (msg.length > 3900) msg = msg.slice(0, 3890) + '\n…';
  return msg;
}
