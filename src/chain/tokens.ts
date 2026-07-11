import type { Address } from 'viem';
import { erc20Abi } from './abis.js';
import { getPublicClient, getHotWalletAddress } from './clients.js';
import type { SupportedChainId } from '../config.js';

export type TokenMeta = {
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
};

const metaCache = new Map<string, TokenMeta>();

export async function getTokenMeta(
  chainId: SupportedChainId,
  address: Address,
): Promise<TokenMeta> {
  const key = `${chainId}:${address.toLowerCase()}`;
  const hit = metaCache.get(key);
  if (hit) return hit;

  const client = getPublicClient(chainId);
  const [decimals, symbol, name] = await Promise.all([
    client.readContract({ address, abi: erc20Abi, functionName: 'decimals' }),
    client.readContract({ address, abi: erc20Abi, functionName: 'symbol' }).catch(() => '???'),
    client.readContract({ address, abi: erc20Abi, functionName: 'name' }).catch(() => 'Unknown'),
  ]);

  const meta: TokenMeta = {
    address,
    symbol: String(symbol),
    name: String(name),
    decimals: Number(decimals),
  };
  metaCache.set(key, meta);
  return meta;
}

export async function getTokenBalance(
  chainId: SupportedChainId,
  token: Address,
  owner?: Address,
): Promise<bigint> {
  const client = getPublicClient(chainId);
  return client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [owner ?? getHotWalletAddress()],
  });
}

export function formatUnits(amount: bigint, decimals: number, maxFrac = 6): string {
  const neg = amount < 0n;
  const a = neg ? -amount : amount;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  const frac = a % base;
  let fracStr = frac.toString().padStart(decimals, '0').slice(0, maxFrac);
  fracStr = fracStr.replace(/0+$/, '');
  const s = fracStr ? `${whole}.${fracStr}` : whole.toString();
  return neg ? `-${s}` : s;
}

export function parsePercentOfBalance(balance: bigint, percent: number): bigint {
  if (percent <= 0 || percent > 100) throw new Error('percent must be 1–100');
  // percent with 2 decimals max via basis points
  const bps = Math.round(percent * 100); // 25.5% → 2550 bps of 10000? Wait
  // Use: amount = balance * percent / 100
  // Support 2 decimal percent: multiply by 100 first
  const scaled = Math.round(percent * 100); // 25 → 2500 meaning 25.00%
  return (balance * BigInt(scaled)) / 10000n;
}

/** Human float → raw units (avoids float dust; max 8 fractional digits) */
export function humanToRaw(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) return 0n;
  const places = Math.min(Math.max(decimals, 0), 18);
  const s = amount.toFixed(Math.min(places, 8));
  const neg = s.startsWith('-');
  const bare = neg ? s.slice(1) : s;
  const [w, f = ''] = bare.split('.');
  const whole = BigInt(w || '0');
  const frac = (f + '0'.repeat(places)).slice(0, places);
  const raw = whole * 10n ** BigInt(places) + BigInt(frac || '0');
  return neg ? -raw : raw;
}

export type SizeMode = 'percent' | 'fixed';

/**
 * Resolve mint deposit size from prefs.
 * - percent: balancePercent of effective balance
 * - fixed: fixedAmountHuman in deposit-token units (e.g. 0.1 WETH)
 * Caps at effective; throws if zero / below dust.
 */
export function resolveDepositAmount(
  effective: bigint,
  opts: {
    sizeMode: SizeMode;
    balancePercent: number;
    fixedAmountHuman: number;
    decimals: number;
    symbol?: string;
  },
): bigint {
  let amount: bigint;
  if (opts.sizeMode === 'fixed') {
    amount = humanToRaw(opts.fixedAmountHuman, opts.decimals);
    if (amount <= 0n) {
      throw new Error(`Fixed amount is 0 — set Fix 0.05/0.1/… in /settings`);
    }
    if (amount > effective) {
      const have = Number(effective) / 10 ** opts.decimals;
      throw new Error(
        `Need ${opts.fixedAmountHuman} ${opts.symbol ?? 'tokens'} but only ~${have.toFixed(6)} available`,
      );
    }
  } else {
    amount = parsePercentOfBalance(effective, opts.balancePercent);
    if (amount <= 0n) throw new Error('Deposit amount is 0 — increase % or fund wallet');
  }
  return amount;
}

export function humanToFloat(amount: bigint, decimals: number): number {
  return Number(amount) / 10 ** decimals;
}
