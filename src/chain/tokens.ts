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

export function humanToFloat(amount: bigint, decimals: number): number {
  return Number(amount) / 10 ** decimals;
}
