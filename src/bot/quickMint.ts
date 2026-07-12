import type { Address } from 'viem';
import { CHAINS, depositAssets, type SupportedChainId } from '../config.js';
import { listPoolsForToken, type ListedPool } from '../chain/pools.js';
import { describeMintPreview } from '../chain/mint.js';
import { getTokenMeta } from '../chain/tokens.js';
import type { UserSession } from './session.js';

import type { DepositMode } from '../db/index.js';

const NATIVE = '0x0000000000000000000000000000000000000000';

/** Pick deposit asset from prefs + pool membership. */
export function pickDepositAsset(
  chainId: SupportedChainId,
  pool: ListedPool,
  mode: DepositMode = 'auto',
): { address: Address; symbol: string } | null {
  const assets = depositAssets(chainId);
  const wrapped = CHAINS[chainId].wrapped.toLowerCase();
  const inPool = (a: Address) => {
    const lower = a.toLowerCase();
    const t0 = pool.token0.toLowerCase();
    const t1 = pool.token1.toLowerCase();
    if (t0 === lower || t1 === lower) return true;
    // v4 native currency (address zero) pairs with wrapped deposit
    if (lower === wrapped && (t0 === NATIVE || t1 === NATIVE)) return true;
    return false;
  };

  const wrappedAsset = assets.find(
    (a) => a.address.toLowerCase() === CHAINS[chainId].wrapped.toLowerCase(),
  );
  const stable = assets.find(
    (a) =>
      (a.symbol === 'USDG' || a.symbol === 'USDT' || a.symbol === 'USDC') && inPool(a.address),
  );
  const wrappedIn = wrappedAsset && inPool(wrappedAsset.address) ? wrappedAsset : null;

  if (mode === 'wrapped') {
    if (wrappedIn) return wrappedIn;
    // fallback
  }
  if (mode === 'stable') {
    if (stable) return stable;
  }
  // auto
  if (wrappedIn) return wrappedIn;
  if (stable) return stable;
  for (const a of assets) {
    if (inPool(a.address)) return a;
  }
  return null;
}

export async function buildQuickMintConfirm(
  s: UserSession,
  ca: Address,
): Promise<{
  text: string;
  pool: ListedPool;
  depositToken: Address;
  depositSymbol: string;
}> {
  if (!s.chainId) throw new Error('No chain set — /settings or /chain first');

  const pools = await listPoolsForToken(s.chainId, ca);
  if (!pools.length) {
    throw new Error('No Uniswap v3/v4 pools for this token on the selected chain');
  }

  const pool = pools[0]!;
  const dep = pickDepositAsset(s.chainId, pool, s.depositMode ?? 'auto');
  if (!dep) {
    throw new Error(
      `No deposit asset (WETH/USDG/USDT/USDC) in top pool ${pool.poolAddress}. Change deposit mode in /settings.`,
    );
  }

  const meta = await getTokenMeta(s.chainId, dep.address);
  const detail = await describeMintPreview({
    chainId: s.chainId,
    poolAddress: pool.poolAddress,
    depositToken: dep.address,
    balancePercent: s.balancePercent,
    widthPercent: s.widthPercent,
    protocol: pool.protocol,
    poolKey: pool.poolKey,
    poolId: pool.poolId,
  });

  const tvl =
    pool.tvlUsd >= 1000
      ? `$${(pool.tvlUsd / 1000).toFixed(1)}k`
      : `$${pool.tvlUsd.toFixed(0)}`;

  const ver = pool.protocol === 'v4' ? 'v4' : 'v3';
  const text =
    `Confirm mint · ${CHAINS[s.chainId].name} · ${ver}\n` +
    `${pool.otherSymbol} · fee ${((pool.fee ?? 0) / 10000).toFixed(2)}% · TVL ${tvl}\n` +
    `width ${s.widthPercent}% · ${meta.symbol}\n\n` +
    `${detail}`;

  return {
    text,
    pool,
    depositToken: dep.address,
    depositSymbol: meta.symbol,
  };
}
