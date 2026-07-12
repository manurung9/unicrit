import type { Address } from 'viem';
import type { RangePreset, SupportedChainId } from '../config.js';
import type { ListedPool } from '../chain/pools.js';
import { getUserPrefs, type DepositMode, type SizeMode } from '../db/index.js';
import type { BridgePreview } from '../chain/relay.js';

export type FlowStep =
  | 'idle'
  | 'await_ca'
  | 'pick_pool'
  | 'pick_width'
  | 'pick_asset'
  | 'await_percent'
  | 'await_settings_percent'
  | 'await_settings_fixed'
  | 'await_settings_tp'
  | 'await_settings_sl'
  | 'confirm_mint'
  | 'pick_close'
  | 'await_bridge_amount'
  | 'bridge_confirm';

export type UserSession = {
  chainId: SupportedChainId;
  widthPercent: RangePreset;
  balancePercent: number;
  sizeMode: SizeMode;
  fixedAmountHuman: number;
  depositMode: DepositMode;
  step: FlowStep;
  tokenCa?: Address;
  pools?: ListedPool[];
  selectedPool?: ListedPool;
  depositToken?: Address;
  depositSymbol?: string;
  closeTokenIds?: string[];
  /** /tokens list for swap buttons */
  walletTokens?: { address: Address; symbol: string }[];
  /** /bridge flow */
  bridgeFromChain?: SupportedChainId;
  bridgeToChain?: SupportedChainId;
  bridgeFromSymbol?: string;
  bridgeToSymbol?: string;
  bridgeAmount?: bigint;
  bridgePreview?: BridgePreview;
};

const sessions = new Map<number, UserSession>();

export function getSession(userId: number): UserSession {
  let s = sessions.get(userId);
  if (!s) {
    const prefs = getUserPrefs(userId);
    s = {
      chainId: prefs.chainId,
      widthPercent: prefs.widthPercent,
      balancePercent: prefs.balancePercent,
      sizeMode: prefs.sizeMode,
      fixedAmountHuman: prefs.fixedAmountHuman,
      depositMode: prefs.depositMode,
      step: 'idle',
    };
    sessions.set(userId, s);
  }
  return s;
}

/** Apply prefs into live session (after /settings change). */
export function syncSessionFromPrefs(userId: number): UserSession {
  const prefs = getUserPrefs(userId);
  const s = getSession(userId);
  s.chainId = prefs.chainId;
  s.widthPercent = prefs.widthPercent;
  s.balancePercent = prefs.balancePercent;
  s.sizeMode = prefs.sizeMode;
  s.fixedAmountHuman = prefs.fixedAmountHuman;
  s.depositMode = prefs.depositMode;
  return s;
}

/** Clear bridge-only session fields. */
export function clearBridgeSession(s: UserSession): void {
  s.bridgeFromChain = undefined;
  s.bridgeToChain = undefined;
  s.bridgeFromSymbol = undefined;
  s.bridgeToSymbol = undefined;
  s.bridgeAmount = undefined;
  s.bridgePreview = undefined;
}

/** Reset mint/close/bridge flow; keep persistent prefs. */
export function resetFlow(userId: number): void {
  const s = getSession(userId);
  const { chainId, widthPercent, balancePercent, sizeMode, fixedAmountHuman, depositMode } = s;
  s.step = 'idle';
  s.tokenCa = undefined;
  s.pools = undefined;
  s.selectedPool = undefined;
  s.depositToken = undefined;
  s.depositSymbol = undefined;
  s.closeTokenIds = undefined;
  clearBridgeSession(s);
  s.chainId = chainId;
  s.widthPercent = widthPercent;
  s.balancePercent = balancePercent;
  s.sizeMode = sizeMode;
  s.fixedAmountHuman = fixedAmountHuman;
  s.depositMode = depositMode;
}

export function clearSession(userId: number): void {
  sessions.delete(userId);
}
