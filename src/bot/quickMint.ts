import type { Address } from 'viem';
import { CHAINS, depositAssets, type SupportedChainId } from '../config.js';
import { listPoolsForToken, type ListedPool } from '../chain/pools.js';
import { describeMintPreview } from '../chain/mint.js';
import { getTokenMeta } from '../chain/tokens.js';
import { getEffectiveDepositBalance } from '../chain/wrap.js';
import type { UserSession } from './session.js';

import type { DepositMode } from '../db/index.js';

const NATIVE = '0x0000000000000000000000000000000000000000';

export function isDepositInPool(
  chainId: SupportedChainId,
  pool: ListedPool,
  deposit: Address,
): boolean {
  const lower = deposit.toLowerCase();
  const t0 = pool.token0.toLowerCase();
  const t1 = pool.token1.toLowerCase();
  if (t0 === lower || t1 === lower) return true;
  const wrapped = CHAINS[chainId].wrapped.toLowerCase();
  // v4 native currency (address zero) pairs with wrapped deposit
  if (lower === wrapped && (t0 === NATIVE || t1 === NATIVE)) return true;
  if (lower === NATIVE && (t0 === wrapped || t1 === wrapped)) return true;
  return false;
}

/** Pick deposit asset from prefs + pool membership. */
export function pickDepositAsset(
  chainId: SupportedChainId,
  pool: ListedPool,
  mode: DepositMode = 'auto',
): { address: Address; symbol: string } | null {
  const assets = depositAssets(chainId);
  const inPool = (a: Address) => isDepositInPool(chainId, pool, a);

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
    // fallback to whatever is in pool
  }
  if (mode === 'stable') {
    if (stable) return stable;
    // fallback — do NOT keep a stable address that isn't in this pool
  }
  // auto / fallback: prefer wrapped (native can auto-wrap), then stable
  if (wrappedIn) return wrappedIn;
  if (stable) return stable;
  for (const a of assets) {
    if (inPool(a.address)) return a;
  }
  return null;
}

/**
 * Balance-aware deposit pick. Prefer settings mode when funded; otherwise pick
 * the pool leg the wallet can actually pay (native+WETH counts for wrapped).
 */
export async function pickDepositAssetSmart(
  chainId: SupportedChainId,
  pool: ListedPool,
  mode: DepositMode = 'auto',
): Promise<{ address: Address; symbol: string; note?: string } | null> {
  const preferred = pickDepositAsset(chainId, pool, mode);
  const candidates: { address: Address; symbol: string }[] = [];
  const seen = new Set<string>();
  const push = (a: { address: Address; symbol: string } | null | undefined) => {
    if (!a) return;
    const k = a.address.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    candidates.push(a);
  };
  push(preferred);
  push(pickDepositAsset(chainId, pool, 'wrapped'));
  push(pickDepositAsset(chainId, pool, 'stable'));
  push(pickDepositAsset(chainId, pool, 'auto'));

  if (!candidates.length) return null;

  type Scored = {
    address: Address;
    symbol: string;
    effective: bigint;
    note?: string;
  };
  const scored: Scored[] = [];
  for (const c of candidates) {
    try {
      const eff = await getEffectiveDepositBalance(chainId, c.address);
      scored.push({ ...c, effective: eff.effective });
    } catch {
      scored.push({ ...c, effective: 0n });
    }
  }

  // Prefer preferred if it has any balance (incl. wrappable native for WETH)
  if (preferred) {
    const pref = scored.find(
      (s) => s.address.toLowerCase() === preferred.address.toLowerCase(),
    );
    if (pref && pref.effective > 0n) {
      return {
        address: pref.address,
        symbol: pref.symbol,
        note:
          preferred.symbol !== pref.symbol
            ? undefined
            : mode !== 'auto'
              ? `deposit mode ${mode}`
              : undefined,
      };
    }
  }

  // Else: highest effective balance among pool deposit assets
  scored.sort((a, b) => (a.effective < b.effective ? 1 : a.effective > b.effective ? -1 : 0));
  const best = scored[0]!;
  if (best.effective > 0n) {
    const switched =
      preferred && preferred.address.toLowerCase() !== best.address.toLowerCase();
    return {
      address: best.address,
      symbol: best.symbol,
      note: switched
        ? `auto-switched from ${preferred!.symbol} (unfunded) → ${best.symbol} (funded)`
        : undefined,
    };
  }

  // Nothing funded — still return preferred/best so mint can wrap or clear-error
  if (preferred) return { ...preferred, note: 'no balance yet — wrap/swap may fund' };
  return { address: best.address, symbol: best.symbol };
}

/**
 * Known deposit legs present in a pool (WETH/WBNB or stables).
 * Native (address zero) maps to wrapped for deposit.
 */
export function knownDepositLegsInPool(
  chainId: SupportedChainId,
  currencyA: Address,
  currencyB: Address,
): { address: Address; symbol: string }[] {
  const c = CHAINS[chainId];
  const wrapped = c.wrapped.toLowerCase();
  const a = currencyA.toLowerCase();
  const b = currencyB.toLowerCase();
  const out: { address: Address; symbol: string }[] = [];
  const seen = new Set<string>();

  const add = (address: Address, symbol: string) => {
    const k = address.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ address, symbol });
  };

  // Native ETH/BNB in pool → deposit as WETH/WBNB (auto-wrap)
  if (a === NATIVE || b === NATIVE) {
    add(c.wrapped, c.wrappedSymbol);
  }
  if (a === wrapped || b === wrapped) {
    add(c.wrapped, c.wrappedSymbol);
  }
  if (c.usdg && (a === c.usdg.toLowerCase() || b === c.usdg.toLowerCase())) {
    add(c.usdg, 'USDG');
  }
  if (c.usdt && (a === c.usdt.toLowerCase() || b === c.usdt.toLowerCase())) {
    add(c.usdt, 'USDT');
  }
  if (c.usdc && (a === c.usdc.toLowerCase() || b === c.usdc.toLowerCase())) {
    add(c.usdc, 'USDC');
  }
  return out;
}

/**
 * Resolve deposit from on-chain pool currencies (not stale session token).
 * Dep Auto always re-picks from the pool; manual asset pick only kept if still valid.
 */
export async function resolveDepositForPool(
  chainId: SupportedChainId,
  pool: ListedPool,
  mode: DepositMode,
  current?: Address,
  /** true when user explicitly tapped Asset… — keep if still in pool */
  userPicked = false,
): Promise<{ address: Address; symbol: string; note?: string }> {
  // Prefer live currencies (v4 key / listed addresses)
  let c0 = pool.token0;
  let c1 = pool.token1;
  if (pool.protocol === 'v4' && pool.poolKey) {
    c0 = pool.poolKey.currency0;
    c1 = pool.poolKey.currency1;
  } else if (pool.protocol === 'v3' || !pool.protocol) {
    try {
      const { loadPool } = await import('../chain/pools.js');
      const live = await loadPool(chainId, pool.poolAddress as Address);
      c0 = live.token0.address;
      c1 = live.token1.address;
    } catch {
      /* use listed */
    }
  }

  const legs = knownDepositLegsInPool(chainId, c0, c1);
  if (!legs.length) {
    throw new Error(
      `No WETH/stable leg in this pool (${c0.slice(0, 8)}…/${c1.slice(0, 8)}…). ` +
        `Can't single-side deposit — pick another pool.`,
    );
  }

  // Manual pick: keep only if it's still a known leg of THIS pool
  if (userPicked && current) {
    const keep = legs.find((l) => l.address.toLowerCase() === current.toLowerCase());
    if (keep) {
      return { address: keep.address, symbol: keep.symbol, note: 'user-picked deposit' };
    }
  }

  // Score legs by effective balance (WETH includes wrappable native)
  type Scored = { address: Address; symbol: string; effective: bigint };
  const scored: Scored[] = [];
  for (const leg of legs) {
    try {
      const eff = await getEffectiveDepositBalance(chainId, leg.address);
      scored.push({ ...leg, effective: eff.effective });
    } catch {
      scored.push({ ...leg, effective: 0n });
    }
  }

  const bySym = (sym: string) =>
    scored.find((s) => s.symbol.toUpperCase() === sym.toUpperCase());

  let pick: Scored | undefined;

  if (mode === 'wrapped') {
    pick =
      bySym(CHAINS[chainId].wrappedSymbol) ??
      scored.find((s) => s.address.toLowerCase() === CHAINS[chainId].wrapped.toLowerCase());
  } else if (mode === 'stable') {
    pick =
      bySym('USDG') ?? bySym('USDT') ?? bySym('USDC') ??
      scored.find((s) => ['USDG', 'USDT', 'USDC'].includes(s.symbol.toUpperCase()));
  }

  // Dep Auto (or mode fallback): fundable leg first, prefer WETH when both funded
  if (!pick || mode === 'auto') {
    const funded = scored.filter((s) => s.effective > 0n);
    if (funded.length) {
      // Prefer wrapped if funded (native→wrap path), else highest balance
      const wrappedFunded = funded.find(
        (s) => s.address.toLowerCase() === CHAINS[chainId].wrapped.toLowerCase(),
      );
      if (mode === 'auto' && wrappedFunded) {
        pick = wrappedFunded;
      } else {
        funded.sort((a, b) => (a.effective < b.effective ? 1 : -1));
        pick = funded[0];
      }
    } else {
      // Nothing funded yet — still choose a valid leg (wrap/auto-swap may fund)
      pick =
        scored.find(
          (s) => s.address.toLowerCase() === CHAINS[chainId].wrapped.toLowerCase(),
        ) ?? scored[0];
    }
  }

  // Mode stable/wrapped requested a leg not in pool → fall back to any fundable/on-pool leg
  if (!pick) {
    const funded = scored.filter((s) => s.effective > 0n);
    funded.sort((a, b) => (a.effective < b.effective ? 1 : -1));
    pick = funded[0] ?? scored[0];
  }

  if (!pick) {
    throw new Error('Could not resolve deposit token for pool');
  }

  const notes: string[] = [];
  if (mode === 'auto') {
    notes.push(`Dep Auto → ${pick.symbol}`);
  } else if (
    mode === 'stable' &&
    !['USDG', 'USDT', 'USDC'].includes(pick.symbol.toUpperCase())
  ) {
    notes.push(`stable not in pool → using ${pick.symbol}`);
  } else if (
    mode === 'wrapped' &&
    pick.address.toLowerCase() !== CHAINS[chainId].wrapped.toLowerCase()
  ) {
    notes.push(`${CHAINS[chainId].wrappedSymbol} not in pool → using ${pick.symbol}`);
  }
  if (
    current &&
    current.toLowerCase() !== pick.address.toLowerCase()
  ) {
    notes.push(`was ${current.slice(0, 8)}…`);
  }
  if (
    pick.address.toLowerCase() === CHAINS[chainId].wrapped.toLowerCase() &&
    pick.effective > 0n
  ) {
    // effective includes native — mint will wrap shortfall
    notes.push('native auto-wrap if WETH short');
  }

  return {
    address: pick.address,
    symbol: pick.symbol,
    note: notes.length ? notes.join(' · ') : undefined,
  };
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
