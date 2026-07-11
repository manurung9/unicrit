import fs from 'node:fs';
import path from 'node:path';
import { config, type RangePreset, type SupportedChainId } from '../config.js';

export type LedgerKind = 'deposit' | 'withdrawal' | 'fee_claim';

export type DepositMode = 'auto' | 'wrapped' | 'stable';

/** After close: where to auto-swap recovered tokens */
export type CloseSwapTarget = 'off' | 'eth' | 'usdg';

/** percent of balance vs fixed deposit-token amount (e.g. 0.1 WETH) */
export type SizeMode = 'percent' | 'fixed';

export const FIXED_AMOUNT_PRESETS = [0.05, 0.1, 0.25, 0.5] as const;

export type UserPrefs = {
  chainId: SupportedChainId;
  widthPercent: RangePreset;
  balancePercent: number;
  /** percent = use balancePercent; fixed = use fixedAmountHuman of deposit token */
  sizeMode: SizeMode;
  /** Human units of deposit asset when sizeMode=fixed (e.g. 0.1 ETH/WETH) */
  fixedAmountHuman: number;
  /** auto = WETH if in pool else stable; wrapped = WETH/WBNB; stable = USDG/USDC */
  depositMode: DepositMode;
  /**
   * After close auto-swap:
   * - off: leave tokens as received
   * - eth: memes → ETH + any USDG/USDC → ETH
   * - usdg: memes → USDG/USDC (stable left alone, WETH left alone)
   */
  closeSwapTarget: CloseSwapTarget;
  /** Before mint: if deposit is USDG/USDC and short, swap ETH/WETH → stable */
  autoSwapEthToStable: boolean;
};

type PositionRow = {
  token_id: string;
  chain_id: number;
  pool_address: string | null;
  token0: string;
  token1: string;
  fee: number;
  tick_lower: number | null;
  tick_upper: number | null;
  status: 'open' | 'closed';
  opened_at: number;
  closed_at: number | null;
  /** optional display name / symbol for list */
  label?: string | null;
  /** uniswap version */
  protocol?: 'v3' | 'v4';
};

type LedgerRow = {
  id: number;
  chain_id: number;
  token_id: string;
  kind: LedgerKind;
  token_address: string | null;
  amount_raw: string | null;
  amount_human: number | null;
  usd: number;
  tx_hash: string | null;
  created_at: number;
};

type Store = {
  positions: PositionRow[];
  ledger: LedgerRow[];
  nextLedgerId: number;
  /** telegram user id → prefs */
  prefs: Record<string, UserPrefs>;
};

let store: Store | null = null;
let storePath = '';

function load(): Store {
  if (store) return store;
  storePath = path.resolve(config.dbPath.replace(/\.db$/i, '.json'));
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  if (fs.existsSync(storePath)) {
    store = JSON.parse(fs.readFileSync(storePath, 'utf8')) as Store;
  } else {
    store = { positions: [], ledger: [], nextLedgerId: 1, prefs: {} };
    persist();
  }
  if (!store.prefs) store.prefs = {};
  return store;
}

export const DEFAULT_PREFS: UserPrefs = {
  chainId: 4663,
  widthPercent: 20,
  balancePercent: 50,
  sizeMode: 'percent',
  fixedAmountHuman: 0.1,
  depositMode: 'auto',
  closeSwapTarget: 'eth',
  autoSwapEthToStable: true,
};

function parseDepositMode(v: unknown): DepositMode {
  if (v === 'wrapped' || v === 'stable' || v === 'auto') return v;
  return 'auto';
}

function parseBool(v: unknown, fallback: boolean): boolean {
  if (typeof v === 'boolean') return v;
  return fallback;
}

function parseCloseSwapTarget(p: Partial<UserPrefs> | undefined): CloseSwapTarget {
  if (!p) return 'eth';
  // New field
  if (p.closeSwapTarget === 'off' || p.closeSwapTarget === 'eth' || p.closeSwapTarget === 'usdg') {
    return p.closeSwapTarget;
  }
  // Migrate legacy boolean
  if ('autoSwapToEthOnClose' in p) {
    return parseBool((p as { autoSwapToEthOnClose?: boolean }).autoSwapToEthOnClose, true)
      ? 'eth'
      : 'off';
  }
  return 'eth';
}

function parseSizeMode(v: unknown): SizeMode {
  return v === 'fixed' ? 'fixed' : 'percent';
}

function parseFixedAmount(v: unknown): number {
  const n = Number(v);
  if (Number.isFinite(n) && n > 0 && n <= 1_000_000) return n;
  return DEFAULT_PREFS.fixedAmountHuman;
}

export function getUserPrefs(telegramUserId: number): UserPrefs {
  const s = load();
  const p = s.prefs[String(telegramUserId)] as Partial<UserPrefs> | undefined;
  if (!p) return { ...DEFAULT_PREFS };
  return {
    chainId: (p.chainId === 56 || p.chainId === 4663 ? p.chainId : 4663) as SupportedChainId,
    widthPercent: ([20, 30, 50] as number[]).includes(Number(p.widthPercent))
      ? (p.widthPercent as RangePreset)
      : 20,
    balancePercent:
      typeof p.balancePercent === 'number' && p.balancePercent > 0 && p.balancePercent <= 100
        ? p.balancePercent
        : 50,
    sizeMode: parseSizeMode(p.sizeMode),
    fixedAmountHuman: parseFixedAmount(p.fixedAmountHuman),
    depositMode: parseDepositMode(p.depositMode),
    closeSwapTarget: parseCloseSwapTarget(p),
    autoSwapEthToStable: parseBool(p.autoSwapEthToStable, true),
  };
}

/** Human-readable size line for settings / previews */
export function formatSizePref(p: Pick<UserPrefs, 'sizeMode' | 'balancePercent' | 'fixedAmountHuman'>): string {
  if (p.sizeMode === 'fixed') return `${p.fixedAmountHuman} (fixed)`;
  return `${p.balancePercent}% of balance`;
}

export function setUserPrefs(
  telegramUserId: number,
  patch: Partial<UserPrefs>,
): UserPrefs {
  const s = load();
  const cur = getUserPrefs(telegramUserId);
  const next: UserPrefs = { ...cur, ...patch };
  s.prefs[String(telegramUserId)] = next;
  persist();
  return next;
}

export function getPositionOpenedAt(chainId: SupportedChainId, tokenId: string): number | null {
  const s = load();
  const row = s.positions.find((p) => p.chain_id === chainId && p.token_id === tokenId);
  return row?.opened_at ?? null;
}

export function setPositionLabel(
  chainId: SupportedChainId,
  tokenId: string,
  label: string,
): void {
  const s = load();
  const row = s.positions.find((p) => p.chain_id === chainId && p.token_id === tokenId);
  if (row) {
    row.label = label;
    persist();
  }
}

function persist(): void {
  if (!store) return;
  fs.writeFileSync(storePath, JSON.stringify(store, null, 2));
}

/** Initialize store (call on boot). */
export function getDb(): Store {
  return load();
}

export function recordOpenPosition(row: {
  chainId: SupportedChainId;
  tokenId: string;
  poolAddress: string;
  token0: string;
  token1: string;
  fee: number;
  tickLower: number;
  tickUpper: number;
  protocol?: 'v3' | 'v4';
}): void {
  const s = load();
  const existing = s.positions.find(
    (p) =>
      p.chain_id === row.chainId &&
      p.token_id === row.tokenId &&
      (p.protocol ?? 'v3') === (row.protocol ?? 'v3'),
  );
  if (existing) {
    existing.status = 'open';
    existing.closed_at = null;
    existing.pool_address = row.poolAddress;
    existing.tick_lower = row.tickLower;
    existing.tick_upper = row.tickUpper;
    existing.protocol = row.protocol ?? 'v3';
  } else {
    s.positions.push({
      token_id: row.tokenId,
      chain_id: row.chainId,
      pool_address: row.poolAddress,
      token0: row.token0,
      token1: row.token1,
      fee: row.fee,
      tick_lower: row.tickLower,
      tick_upper: row.tickUpper,
      status: 'open',
      opened_at: Date.now(),
      closed_at: null,
      protocol: row.protocol ?? 'v3',
    });
  }
  persist();
}

export function getPositionProtocol(
  chainId: SupportedChainId,
  tokenId: string,
): 'v3' | 'v4' {
  const s = load();
  const row = s.positions.find((p) => p.chain_id === chainId && p.token_id === tokenId);
  return row?.protocol === 'v4' ? 'v4' : 'v3';
}

export function recordLedger(entry: {
  chainId: SupportedChainId;
  tokenId: string;
  kind: LedgerKind;
  tokenAddress?: string;
  amountRaw?: string;
  amountHuman?: number;
  usd: number;
  txHash?: string;
}): void {
  const s = load();
  s.ledger.push({
    id: s.nextLedgerId++,
    chain_id: entry.chainId,
    token_id: entry.tokenId,
    kind: entry.kind,
    token_address: entry.tokenAddress ?? null,
    amount_raw: entry.amountRaw ?? null,
    amount_human: entry.amountHuman ?? null,
    usd: entry.usd,
    tx_hash: entry.txHash ?? null,
    created_at: Date.now(),
  });
  persist();
}

export function markClosed(chainId: SupportedChainId, tokenId: string): void {
  const s = load();
  const row = s.positions.find((p) => p.chain_id === chainId && p.token_id === tokenId);
  if (row) {
    row.status = 'closed';
    row.closed_at = Date.now();
    persist();
  }
}

export function sumLedger(
  chainId: SupportedChainId,
  tokenId: string,
  kind: LedgerKind,
): number {
  const s = load();
  return s.ledger
    .filter((l) => l.chain_id === chainId && l.token_id === tokenId && l.kind === kind)
    .reduce((a, b) => a + (b.usd || 0), 0);
}

export type LedgerEntry = {
  chainId: number;
  tokenId: string;
  kind: LedgerKind;
  tokenAddress: string | null;
  amountRaw: string | null;
  amountHuman: number | null;
  usd: number;
  txHash: string | null;
  createdAt: number;
};

export function getLedgerEntries(
  chainId: SupportedChainId | null,
  tokenId?: string,
  kind?: LedgerKind,
): LedgerEntry[] {
  const s = load();
  return s.ledger
    .filter((l) => {
      if (chainId != null && l.chain_id !== chainId) return false;
      if (tokenId != null && l.token_id !== tokenId) return false;
      if (kind != null && l.kind !== kind) return false;
      return true;
    })
    .map((l) => ({
      chainId: l.chain_id,
      tokenId: l.token_id,
      kind: l.kind,
      tokenAddress: l.token_address,
      amountRaw: l.amount_raw,
      amountHuman: l.amount_human,
      usd: l.usd,
      txHash: l.tx_hash,
      createdAt: l.created_at,
    }));
}

export function sumAllLedger(chainId: SupportedChainId | null, kind: LedgerKind): number {
  const s = load();
  return s.ledger
    .filter((l) => l.kind === kind && (chainId == null || l.chain_id === chainId))
    .reduce((a, b) => a + (b.usd || 0), 0);
}

export function listTrackedTokenIds(
  chainId: SupportedChainId,
  status: 'open' | 'closed' | 'all' = 'open',
): string[] {
  const s = load();
  return s.positions
    .filter((p) => p.chain_id === chainId && (status === 'all' || p.status === status))
    .map((p) => p.token_id);
}

export type TrackedPosition = {
  tokenId: string;
  chainId: number;
  poolAddress: string | null;
  token0: string;
  token1: string;
  fee: number;
  tickLower: number | null;
  tickUpper: number | null;
  status: 'open' | 'closed';
  openedAt: number;
  closedAt: number | null;
  label: string | null;
  protocol: 'v3' | 'v4';
};

function mapPositionRow(p: PositionRow): TrackedPosition {
  return {
    tokenId: p.token_id,
    chainId: p.chain_id,
    poolAddress: p.pool_address,
    token0: p.token0,
    token1: p.token1,
    fee: p.fee,
    tickLower: p.tick_lower,
    tickUpper: p.tick_upper,
    status: p.status,
    openedAt: p.opened_at,
    closedAt: p.closed_at,
    label: p.label ?? null,
    protocol: (p.protocol === 'v4' ? 'v4' : 'v3') as 'v3' | 'v4',
  };
}

/** Positions tracked in the local ledger DB (open + closed). */
export function listTrackedPositions(
  chainId: SupportedChainId | null,
  status: 'open' | 'closed' | 'all' = 'all',
): TrackedPosition[] {
  const s = load();
  return s.positions
    .filter((p) => {
      if (chainId != null && p.chain_id !== chainId) return false;
      if (status !== 'all' && p.status !== status) return false;
      return true;
    })
    .map(mapPositionRow)
    // newest activity first (closed_at, else opened_at)
    .sort((a, b) => (b.closedAt ?? b.openedAt) - (a.closedAt ?? a.openedAt));
}

/** Lookup one tracked position by token id (prefer chain, else any). */
export function getTrackedPosition(
  tokenId: string,
  chainId?: SupportedChainId | null,
): TrackedPosition | null {
  const id = tokenId.replace(/^#/, '').trim();
  if (!id) return null;
  const s = load();
  const match = (p: PositionRow) => p.token_id === id;
  if (chainId != null) {
    const onChain = s.positions.find((p) => match(p) && p.chain_id === chainId);
    if (onChain) return mapPositionRow(onChain);
  }
  const any = s.positions.find(match);
  return any ? mapPositionRow(any) : null;
}
