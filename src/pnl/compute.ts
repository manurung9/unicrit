import type { Address } from 'viem';
import type { SupportedChainId } from '../config.js';
import { getLedgerEntries, sumAllLedger, sumLedger } from '../db/index.js';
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
