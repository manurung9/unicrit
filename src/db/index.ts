import fs from 'node:fs';
import path from 'node:path';
import {
  config,
  type DexId,
  isDexId,
  isSupportedChainId,
  type SupportedChainId,
} from '../config.js';
import type { LiquidityStrategy } from '../chain/ladder.js';
import type { AskWidthMode } from '../chain/flip.js';

export type { LiquidityStrategy, AskWidthMode };

export type LedgerKind = 'deposit' | 'withdrawal' | 'fee_claim';

/**
 * Which side of the market a ladder sits on.
 * - bid: deposited the quote below market, buying as price falls
 * - ask: deposited the base above market, selling as price rises
 */
export type LadderSide = 'bid' | 'ask';

export type DepositMode = 'auto' | 'wrapped' | 'stable';

/** After close: where to auto-swap recovered tokens */
export type CloseSwapTarget = 'off' | 'eth' | 'usdg';

/** percent of balance vs fixed deposit-token amount (e.g. 0.1 WETH) */
export type SizeMode = 'percent' | 'fixed';

export const FIXED_AMOUNT_PRESETS = [0.05, 0.1, 0.25, 0.5] as const;

/** GMGN market trending interval */
export type ScreenerInterval = '1m' | '5m' | '1h' | '6h' | '24h';

export const SCREENER_INTERVALS = ['1m', '5m', '1h', '6h', '24h'] as const;

export type UserPrefs = {
  chainId: SupportedChainId;
  /** Range width % (1–99). Presets 20/30/50 or custom. */
  widthPercent: number;
  /**
   * Liquidity shape for new mints:
   * - spot: one uniform position (Uniswap's only native shape)
   * - bidask: 5 stacked positions weighted toward the far edge, mirroring Meteora DLMM.
   *   v4 only; v3/PancakeSwap mints fall back to spot.
   */
  strategy: LiquidityStrategy;
  /**
   * How the ask ladder's range is chosen when a flip mints it.
   *
   * - mirror (default): retrace the bid. Same tick span, anchored at the bid's floor
   *   when price has traded below it — so a 50% bid becomes a 100% ask reaching back to
   *   where the bid started. This is the only setting that guarantees the sell ladder can
   *   reach your entry.
   * - fixed: a literal upside from spot, `askWidthPercent` above it.
   */
  askWidthMode: AskWidthMode;
  /** literal upside % for the ask ladder when askWidthMode is 'fixed' */
  askWidthPercent: number;
  /**
   * Auto-flip a bid ladder to the ask side once it is filled past
   * `autoFlipFillPercent`. Off by default — a flip is a real trade, and the
   * watcher should not open one on its own until the user asks for it.
   */
  autoFlip: boolean;
  /** fill % that arms the auto-flip (default 100 = only a fully filled bid) */
  autoFlipFillPercent: number;
  balancePercent: number;
  /** percent = use balancePercent; fixed = use fixedAmountHuman of deposit token */
  sizeMode: SizeMode;
  /** Human units of deposit asset when sizeMode=fixed (e.g. 0.1 ETH/WETH) */
  fixedAmountHuman: number;
  /** auto = WETH if in pool else stable; wrapped = WETH/WBNB; stable = USDG/USDC */
  depositMode: DepositMode;
  /**
   * After close auto-swap (via GMGN — requires gmgn-cli + API key):
   * - off: leave tokens as received
   * - eth: memes → ETH + any USDG/USDC → ETH
   * - usdg: memes → USDG/USDC (stable left alone)
   */
  closeSwapTarget: CloseSwapTarget;
  /** Before mint: if deposit is USDG/USDC and short, swap ETH/WETH → stable */
  autoSwapEthToStable: boolean;
  /**
   * Experimental: global TP/SL watcher (30s poll).
   * Per-position still needs /tp #id to enroll.
   */
  tpSlEnabled: boolean;
  /** Default take-profit PnL % (e.g. 10 = close when PnL ≥ +10%) */
  tpPercent: number;
  /** Default stop-loss PnL % as positive magnitude (e.g. 15 = close when PnL ≤ -15%) */
  slPercent: number;
  /** If false, Close buttons skip confirmation and exit immediately */
  closeConfirm: boolean;
  /**
   * Min pool TVL (USD) for CA pool picker. 0 = show all discovered pools.
   * Default 2000.
   */
  minTvlUsd: number;
  // ── GMGN screener filters ──────────────────────────────────────────────
  /** market trending interval (default 6h) */
  screenerInterval: ScreenerInterval;
  /** min volume USD over the interval (default 300_000) */
  screenerMinVolumeUsd: number;
  /** min KOL / renowned wallet count (default 10) */
  screenerMinKol: number;
  /** min total fees / gas_fee (native units, default 0.5) */
  screenerMinTotalFee: number;
  /** min market cap USD (default 500_000) */
  screenerMinMcapUsd: number;
  /** max market cap USD (default 50_000_000; 0 = no cap) */
  screenerMaxMcapUsd: number;
  /** max tokens to show (default 20, API max 100) */
  screenerLimit: number;
  // ── 5m volume alerts (poll 60s) ─────────────────────────────────────────
  /** push Telegram alert when a new token hits 5m vol filters */
  alertEnabled: boolean;
  alertMinVolumeUsd: number;
  alertMinMcapUsd: number;
  /** 0 = no cap; default 50M */
  alertMaxMcapUsd: number;
  alertMinKol: number;
  alertMinTotalFee: number;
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
  /** v3 venue (uniswap default; pancakeswap on BSC) */
  dex?: DexId;
  /** Experimental TP/SL enrollment for this NFT */
  tp_sl_enabled?: boolean;
  /** Override defaults; null = use prefs */
  tp_percent?: number | null;
  sl_percent?: number | null;
  /**
   * Bid-ask ladder grouping. All rungs minted together share one id and must be
   * closed together — closing a single rung destroys the shape.
   */
  ladder_id?: string;
  /** 0 = widest rung, ascending toward the far edge */
  rung_index?: number;
  /**
   * Flip lineage. A bid ladder that is flipped to the ask side keeps the same
   * flip_group_id across generations, so PnL can be read as one continued trade
   * rather than two unrelated ones.
   */
  flip_group_id?: string;
  /** 0 = original mint, 1 = first flip, … */
  generation?: number;
  /** which side of the market this ladder sits on */
  side?: LadderSide;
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
  /**
   * Set on the two legs of a flip: the bid ladder's withdrawal and the ask ladder's
   * deposit. Both describe the same tokens moving between two of the user's own
   * positions, so summing them into portfolio totals would double-count the round
   * trip. Per-position PnL still reads them; portfolio aggregates skip them.
   */
  internal?: boolean;
};

/** Audit trail for one flip: what came out of the bid, what went into the ask. */
type FlipRow = {
  chain_id: number;
  flip_group_id: string;
  generation: number;
  from_ladder_id: string;
  to_ladder_id: string;
  /** USD actually withdrawn from the bid ladder (principal, fees excluded) */
  withdrawn_usd: number;
  /** fees realized on the way out */
  fees_usd: number;
  /** cost basis carried into the ask ladder — what the bag actually cost */
  carried_basis_usd: number;
  /** base-token units redeployed */
  base_amount_raw: string;
  base_token: string;
  /** quote left behind because the bid was only partly filled */
  quote_left_raw: string;
  quote_token: string;
  /** fill fraction of the bid ladder at flip time, 0–1 */
  filled: number;
  created_at: number;
};

type Store = {
  positions: PositionRow[];
  ledger: LedgerRow[];
  nextLedgerId: number;
  /** telegram user id → prefs */
  prefs: Record<string, UserPrefs>;
  /**
   * Set of v4 token IDs per chain that are confirmed empty (liquidity=0).
   * Key = chainId, Value = array of token_id strings.
   * These are skipped during v4 discovery to avoid re-scanning dead NFTs.
   */
  v4_empty_shells?: Record<string, string[]>;
  /** flip audit trail; optional so existing stores load unchanged */
  flips?: FlipRow[];
  /** flips whose bid closed but whose ask mint has not landed yet */
  pending_flips?: PendingFlipRow[];
};

/**
 * A flip caught between its two transactions: the bid ladder is closed and the tokens are
 * in the wallet, but the ask ladder was never minted.
 *
 * Persisted rather than held in memory because the gap can outlive the process — the
 * retry may come from a button minutes later or from the watcher after a restart, and the
 * carried cost basis is not recoverable from the chain.
 */
type PendingFlipRow = {
  id: string;
  chain_id: number;
  flip_group_id: string;
  generation: number;
  from_ladder_id: string;
  pool_address: string;
  pool_id?: string;
  pool_key?: unknown;
  protocol: 'v3' | 'v4';
  dex: DexId;
  base_token: string;
  base_amount_raw: string;
  quote_token: string;
  quote_left_raw: string;
  carried_basis_usd: number;
  withdrawn_usd: number;
  fees_usd: number;
  filled: number;
  ask_width_percent: number;
  ask_width_mode?: AskWidthMode;
  /** resolved range, so a retry rebuilds the same ladder rather than re-deriving it */
  ask_resolved_width_percent?: number;
  ask_anchor_tick?: number;
  label?: string | null;
  tp_sl_enabled?: boolean;
  tp_percent?: number | null;
  sl_percent?: number | null;
  attempts: number;
  last_error?: string;
  created_at: number;
  updated_at: number;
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
  strategy: 'spot',
  askWidthMode: 'mirror',
  askWidthPercent: 100,
  autoFlip: false,
  autoFlipFillPercent: 100,
  balancePercent: 50,
  sizeMode: 'percent',
  fixedAmountHuman: 0.1,
  depositMode: 'auto',
  closeSwapTarget: 'eth',
  autoSwapEthToStable: true,
  tpSlEnabled: false,
  tpPercent: 10,
  slPercent: 15,
  closeConfirm: true,
  minTvlUsd: 2_000,
  screenerInterval: '6h',
  screenerMinVolumeUsd: 300_000,
  screenerMinKol: 10,
  screenerMinTotalFee: 0.5,
  screenerMinMcapUsd: 500_000,
  screenerMaxMcapUsd: 50_000_000,
  screenerLimit: 20,
  alertEnabled: true,
  alertMinVolumeUsd: 300_000,
  alertMinMcapUsd: 300_000,
  alertMaxMcapUsd: 50_000_000,
  alertMinKol: 3,
  alertMinTotalFee: 0.5,
};

export const MIN_TVL_PRESETS = [0, 500, 2_000, 5_000, 10_000] as const;

export function parseMinTvlUsd(v: unknown, fallback = DEFAULT_PREFS.minTvlUsd): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100_000_000) return fallback;
  return Math.round(n);
}

/** Range width 1–99 inclusive */
export function parseWidthPercent(v: unknown, fallback = 20): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n >= 100) return fallback;
  // keep one decimal max for custom e.g. 12.5
  return Math.round(n * 10) / 10;
}

/**
 * Ask-side upside target, 1–1000%.
 *
 * Not a width: `parseWidthPercent` caps below 100 because a range cannot span more than
 * all of the price below spot, but an upside of +100% (sell into a double) or more is
 * perfectly ordinary — it becomes a 50% width once inverted for the range solver.
 */
export function parseUpsidePercent(v: unknown, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 1000) return fallback;
  return Math.round(n * 10) / 10;
}

/** Auto-flip fill trigger, 1–100. 100 = only flip a fully filled bid. */
export function parseFillPercent(v: unknown, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 100) return fallback;
  return Math.round(n * 10) / 10;
}

function parseTpSlPercent(v: unknown, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 500) return fallback;
  return Math.round(n * 100) / 100;
}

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

function parseScreenerInterval(v: unknown): ScreenerInterval {
  if (typeof v === 'string' && (SCREENER_INTERVALS as readonly string[]).includes(v)) {
    return v as ScreenerInterval;
  }
  return DEFAULT_PREFS.screenerInterval;
}

function parseNonNeg(v: unknown, fallback: number, max = 1e15): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > max) return fallback;
  return n;
}

export function getUserPrefs(telegramUserId: number): UserPrefs {
  const s = load();
  const p = s.prefs[String(telegramUserId)] as Partial<UserPrefs> | undefined;
  if (!p) return { ...DEFAULT_PREFS };
  return {
    chainId: (isSupportedChainId(Number(p.chainId)) ? (p.chainId as SupportedChainId) : 4663),
    widthPercent: parseWidthPercent(p.widthPercent, 20),
    strategy: p.strategy === 'bidask' ? 'bidask' : 'spot',
    askWidthMode: p.askWidthMode === 'fixed' ? 'fixed' : 'mirror',
    askWidthPercent: parseUpsidePercent(p.askWidthPercent, DEFAULT_PREFS.askWidthPercent),
    autoFlip: parseBool(p.autoFlip, DEFAULT_PREFS.autoFlip),
    autoFlipFillPercent: parseFillPercent(
      p.autoFlipFillPercent,
      DEFAULT_PREFS.autoFlipFillPercent,
    ),
    balancePercent:
      typeof p.balancePercent === 'number' && p.balancePercent > 0 && p.balancePercent <= 100
        ? p.balancePercent
        : 50,
    sizeMode: parseSizeMode(p.sizeMode),
    fixedAmountHuman: parseFixedAmount(p.fixedAmountHuman),
    depositMode: parseDepositMode(p.depositMode),
    closeSwapTarget: parseCloseSwapTarget(p),
    autoSwapEthToStable: parseBool(p.autoSwapEthToStable, true),
    tpSlEnabled: parseBool(p.tpSlEnabled, false),
    tpPercent: parseTpSlPercent(p.tpPercent, DEFAULT_PREFS.tpPercent),
    slPercent: parseTpSlPercent(p.slPercent, DEFAULT_PREFS.slPercent),
    closeConfirm: parseBool(p.closeConfirm, true),
    minTvlUsd: parseMinTvlUsd(p.minTvlUsd, DEFAULT_PREFS.minTvlUsd),
    screenerInterval: parseScreenerInterval(p.screenerInterval),
    screenerMinVolumeUsd: parseNonNeg(
      p.screenerMinVolumeUsd,
      DEFAULT_PREFS.screenerMinVolumeUsd,
    ),
    screenerMinKol: Math.round(
      parseNonNeg(p.screenerMinKol, DEFAULT_PREFS.screenerMinKol, 10_000),
    ),
    screenerMinTotalFee: parseNonNeg(
      p.screenerMinTotalFee,
      DEFAULT_PREFS.screenerMinTotalFee,
      1e9,
    ),
    screenerMinMcapUsd: parseNonNeg(p.screenerMinMcapUsd, DEFAULT_PREFS.screenerMinMcapUsd),
    screenerMaxMcapUsd: parseNonNeg(
      p.screenerMaxMcapUsd,
      DEFAULT_PREFS.screenerMaxMcapUsd,
    ),
    screenerLimit: Math.min(
      100,
      Math.max(1, Math.round(parseNonNeg(p.screenerLimit, DEFAULT_PREFS.screenerLimit, 100))),
    ),
    alertEnabled: parseBool(p.alertEnabled, DEFAULT_PREFS.alertEnabled),
    alertMinVolumeUsd: parseNonNeg(p.alertMinVolumeUsd, DEFAULT_PREFS.alertMinVolumeUsd),
    alertMinMcapUsd: parseNonNeg(p.alertMinMcapUsd, DEFAULT_PREFS.alertMinMcapUsd),
    alertMaxMcapUsd: parseNonNeg(p.alertMaxMcapUsd, DEFAULT_PREFS.alertMaxMcapUsd),
    alertMinKol: Math.round(
      parseNonNeg(p.alertMinKol, DEFAULT_PREFS.alertMinKol, 10_000),
    ),
    alertMinTotalFee: parseNonNeg(p.alertMinTotalFee, DEFAULT_PREFS.alertMinTotalFee, 1e9),
  };
}

/** Users who have 5m volume alerts enabled (for the background poller). */
export function listPrefsWithAlertsEnabled(): { userId: number; prefs: UserPrefs }[] {
  const s = load();
  const out: { userId: number; prefs: UserPrefs }[] = [];
  for (const key of Object.keys(s.prefs ?? {})) {
    const id = Number(key);
    if (!Number.isFinite(id)) continue;
    const prefs = getUserPrefs(id);
    if (prefs.alertEnabled) out.push({ userId: id, prefs });
  }
  return out;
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
  dex?: DexId;
  /** set for bid-ask ladder rungs; all rungs of one mint share it */
  ladderId?: string;
  rungIndex?: number;
  /** flip lineage — carried across generations of the same trade */
  flipGroupId?: string;
  generation?: number;
  side?: LadderSide;
}): void {
  const s = load();
  const protocol = row.protocol ?? 'v3';
  const dex: DexId = row.dex ?? 'uniswap';
  const existing = s.positions.find(
    (p) =>
      p.chain_id === row.chainId &&
      p.token_id === row.tokenId &&
      (p.protocol ?? 'v3') === protocol &&
      (p.dex ?? 'uniswap') === dex,
  );
  if (existing) {
    // Don't re-open a position that was already closed — it may just be an NFT
    // the wallet still holds but with no active liquidity.  If the position was
    // re-minted later (new deposit), the mint handler will re-open it with a
    // fresh opened_at.  Auto-discovery only adds new positions.
    if (existing.status === 'closed' && existing.closed_at != null) return;
    // Update stale metadata (tick/pool) but keep existing status
    existing.pool_address = row.poolAddress;
    existing.tick_lower = row.tickLower;
    existing.tick_upper = row.tickUpper;
    existing.protocol = protocol;
    existing.dex = dex;
    if (row.ladderId) {
      existing.ladder_id = row.ladderId;
      existing.rung_index = row.rungIndex;
    }
    if (row.flipGroupId) {
      existing.flip_group_id = row.flipGroupId;
      existing.generation = row.generation ?? 0;
      existing.side = row.side ?? existing.side;
    }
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
      protocol,
      dex,
      ...(row.ladderId ? { ladder_id: row.ladderId, rung_index: row.rungIndex } : {}),
      ...(row.flipGroupId
        ? {
            flip_group_id: row.flipGroupId,
            generation: row.generation ?? 0,
            side: row.side ?? 'bid',
          }
        : row.side
          ? { side: row.side }
          : {}),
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

export function getPositionDex(
  chainId: SupportedChainId,
  tokenId: string,
  protocol: 'v3' | 'v4' = 'v3',
): DexId {
  const s = load();
  const row = s.positions.find(
    (p) =>
      p.chain_id === chainId &&
      p.token_id === tokenId &&
      (p.protocol ?? 'v3') === protocol,
  );
  return isDexId(row?.dex) ? row.dex : 'uniswap';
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
  /** flip leg — excluded from portfolio aggregates so the round trip nets out */
  internal?: boolean;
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
    ...(entry.internal ? { internal: true } : {}),
  });
  persist();
}

export function markClosed(chainId: SupportedChainId, tokenId: string): void {
  const s = load();
  const row = s.positions.find((p) => p.chain_id === chainId && p.token_id === tokenId);
  if (row) {
    row.status = 'closed';
    row.closed_at = Date.now();
    row.tp_sl_enabled = false;
    persist();
  }
}

export type PositionTpSl = {
  tokenId: string;
  chainId: number;
  protocol: 'v3' | 'v4';
  dex: DexId;
  label: string | null;
  status: 'open' | 'closed';
  tpSlEnabled: boolean;
  tpPercent: number | null;
  slPercent: number | null;
  /** set when this position is one rung of a bid-ask ladder */
  ladderId: string | null;
};

function findPositionRow(
  chainId: SupportedChainId | null,
  tokenId: string,
): PositionRow | undefined {
  const s = load();
  const id = tokenId.replace(/^#/, '').trim();
  if (chainId != null) {
    const on = s.positions.find((p) => p.chain_id === chainId && p.token_id === id);
    if (on) return on;
  }
  return s.positions.find((p) => p.token_id === id);
}

/** Enable/disable experimental TP/SL on a tracked position. */
export function setPositionTpSl(
  chainId: SupportedChainId | null,
  tokenId: string,
  opts: { enabled: boolean; tpPercent?: number | null; slPercent?: number | null },
): PositionTpSl | null {
  const row = findPositionRow(chainId, tokenId);
  if (!row) return null;

  // A ladder is one position as far as the user is concerned — enrolling or unenrolling
  // any rung applies to all of them, so TP/SL can never dismantle the shape by closing
  // one leg. Returns the addressed rung.
  const s = load();
  const targets = row.ladder_id
    ? s.positions.filter((p) => p.ladder_id === row.ladder_id && p.chain_id === row.chain_id)
    : [row];

  for (const t of targets) {
    t.tp_sl_enabled = opts.enabled;
    if (opts.tpPercent !== undefined) {
      t.tp_percent =
        opts.tpPercent == null ? null : parseTpSlPercent(opts.tpPercent, DEFAULT_PREFS.tpPercent);
    }
    if (opts.slPercent !== undefined) {
      t.sl_percent =
        opts.slPercent == null ? null : parseTpSlPercent(opts.slPercent, DEFAULT_PREFS.slPercent);
    }
    if (!opts.enabled) {
      t.tp_percent = t.tp_percent ?? null;
      t.sl_percent = t.sl_percent ?? null;
    }
  }
  persist();
  return {
    tokenId: row.token_id,
    chainId: row.chain_id,
    protocol: row.protocol === 'v4' ? 'v4' : 'v3',
    dex: isDexId(row.dex) ? row.dex : 'uniswap',
    label: row.label ?? null,
    status: row.status,
    tpSlEnabled: !!row.tp_sl_enabled,
    tpPercent: row.tp_percent ?? null,
    slPercent: row.sl_percent ?? null,
    ladderId: row.ladder_id ?? null,
  };
}

export function getPositionTpSl(
  chainId: SupportedChainId | null,
  tokenId: string,
): PositionTpSl | null {
  const row = findPositionRow(chainId, tokenId);
  if (!row) return null;
  return {
    tokenId: row.token_id,
    chainId: row.chain_id,
    protocol: row.protocol === 'v4' ? 'v4' : 'v3',
    dex: isDexId(row.dex) ? row.dex : 'uniswap',
    label: row.label ?? null,
    status: row.status,
    tpSlEnabled: !!row.tp_sl_enabled,
    tpPercent: row.tp_percent ?? null,
    slPercent: row.sl_percent ?? null,
    ladderId: row.ladder_id ?? null,
  };
}

/** Open positions with TP/SL enrolled (any chain). */
export function listTpSlEnrolledPositions(): PositionTpSl[] {
  const s = load();
  return s.positions
    .filter((p) => p.status === 'open' && p.tp_sl_enabled)
    .map((p) => ({
      tokenId: p.token_id,
      chainId: p.chain_id,
      protocol: (p.protocol === 'v4' ? 'v4' : 'v3') as 'v3' | 'v4',
      dex: (isDexId(p.dex) ? p.dex : 'uniswap') as DexId,
      label: p.label ?? null,
      status: p.status,
      tpSlEnabled: true,
      tpPercent: p.tp_percent ?? null,
      slPercent: p.sl_percent ?? null,
      ladderId: p.ladder_id ?? null,
    }));
}

/** Users who have auto-flip enabled (for the background watcher). */
export function listPrefsWithAutoFlipEnabled(): { userId: number; prefs: UserPrefs }[] {
  const s = load();
  const out: { userId: number; prefs: UserPrefs }[] = [];
  for (const key of Object.keys(s.prefs ?? {})) {
    const id = Number(key);
    if (!Number.isFinite(id)) continue;
    const prefs = getUserPrefs(id);
    if (prefs.autoFlip) out.push({ userId: id, prefs });
  }
  return out;
}

/** Open bid-side ladders on a chain, grouped by ladder id. */
export function listOpenBidLadders(
  chainId: SupportedChainId,
): { ladderId: string; rungs: TrackedPosition[] }[] {
  const groups = groupByLadder(listTrackedPositions(chainId, 'open'));
  return groups
    .filter((g) => g.ladderId && g.rungs.length > 0 && g.rungs[0].side !== 'ask')
    .map((g) => ({ ladderId: g.ladderId!, rungs: g.rungs }));
}

/** Any user prefs with experimental watcher on (for defaults + notify). */
export function listPrefsWithTpSlEnabled(): { userId: number; prefs: UserPrefs }[] {
  const s = load();
  const out: { userId: number; prefs: UserPrefs }[] = [];
  for (const [uid, raw] of Object.entries(s.prefs ?? {})) {
    const id = Number(uid);
    if (!Number.isFinite(id)) continue;
    const prefs = getUserPrefs(id);
    if (prefs.tpSlEnabled) out.push({ userId: id, prefs });
  }
  return out;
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
  /** true for the withdrawal/deposit pair a flip creates */
  internal: boolean;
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
      internal: !!l.internal,
    }));
}

/**
 * Portfolio-wide ledger total.
 *
 * Flip legs are skipped: a flip books a withdrawal on the bid ladder and a deposit on
 * the ask ladder for the same tokens, so counting both would show the round trip as
 * fresh capital in and realized money out. Per-position sums still include them —
 * only the aggregate has the double-count problem.
 */
export function sumAllLedger(chainId: SupportedChainId | null, kind: LedgerKind): number {
  const s = load();
  return s.ledger
    .filter(
      (l) => l.kind === kind && !l.internal && (chainId == null || l.chain_id === chainId),
    )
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
  dex: DexId;
  /** set when this position is one rung of a bid-ask ladder */
  ladderId: string | null;
  rungIndex: number | null;
  /** flip lineage — same id across every generation of one continued trade */
  flipGroupId: string | null;
  generation: number;
  side: LadderSide;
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
    dex: isDexId(p.dex) ? p.dex : 'uniswap',
    ladderId: p.ladder_id ?? null,
    rungIndex: p.rung_index ?? null,
    flipGroupId: p.flip_group_id ?? null,
    generation: p.generation ?? 0,
    side: p.side === 'ask' ? 'ask' : 'bid',
  };
}

/**
 * Collapse a position list into logical units: each bid-ask ladder becomes one entry
 * holding all its rungs, standalone positions become single-element entries.
 * Rungs are ordered widest-first so `rungs[0]` is the representative position.
 */
export function groupByLadder(positions: TrackedPosition[]): {
  key: string;
  ladderId: string | null;
  rungs: TrackedPosition[];
}[] {
  const out: { key: string; ladderId: string | null; rungs: TrackedPosition[] }[] = [];
  const byLadder = new Map<string, { key: string; ladderId: string | null; rungs: TrackedPosition[] }>();
  for (const p of positions) {
    if (!p.ladderId) {
      out.push({ key: `${p.chainId}:${p.tokenId}`, ladderId: null, rungs: [p] });
      continue;
    }
    const key = `${p.chainId}:${p.ladderId}`;
    const found = byLadder.get(key);
    if (found) {
      found.rungs.push(p);
    } else {
      const entry = { key, ladderId: p.ladderId, rungs: [p] };
      byLadder.set(key, entry);
      out.push(entry);
    }
  }
  for (const e of byLadder.values()) {
    e.rungs.sort((a, b) => (a.rungIndex ?? 0) - (b.rungIndex ?? 0));
  }
  return out;
}

/** All rungs of a ladder, widest first. */
export function listLadderPositions(
  chainId: SupportedChainId | null,
  ladderId: string,
  status: 'open' | 'closed' | 'all' = 'all',
): TrackedPosition[] {
  const s = load();
  return s.positions
    .filter((p) => {
      if (p.ladder_id !== ladderId) return false;
      if (chainId != null && p.chain_id !== chainId) return false;
      if (status !== 'all' && p.status !== status) return false;
      return true;
    })
    .map(mapPositionRow)
    .sort((a, b) => (a.rungIndex ?? 0) - (b.rungIndex ?? 0));
}

export type FlipRecord = {
  chainId: number;
  flipGroupId: string;
  generation: number;
  fromLadderId: string;
  toLadderId: string;
  withdrawnUsd: number;
  feesUsd: number;
  carriedBasisUsd: number;
  baseAmountRaw: string;
  baseToken: string;
  quoteLeftRaw: string;
  quoteToken: string;
  filled: number;
  createdAt: number;
};

/** Persist a flip's snapshot — the audit trail behind the carried cost basis. */
export function recordFlip(f: Omit<FlipRecord, 'createdAt'>): void {
  const s = load();
  if (!s.flips) s.flips = [];
  s.flips.push({
    chain_id: f.chainId,
    flip_group_id: f.flipGroupId,
    generation: f.generation,
    from_ladder_id: f.fromLadderId,
    to_ladder_id: f.toLadderId,
    withdrawn_usd: f.withdrawnUsd,
    fees_usd: f.feesUsd,
    carried_basis_usd: f.carriedBasisUsd,
    base_amount_raw: f.baseAmountRaw,
    base_token: f.baseToken,
    quote_left_raw: f.quoteLeftRaw,
    quote_token: f.quoteToken,
    filled: f.filled,
    created_at: Date.now(),
  });
  persist();
}

export type PendingFlip = {
  id: string;
  chainId: number;
  flipGroupId: string;
  generation: number;
  fromLadderId: string;
  poolAddress: string;
  poolId?: string;
  poolKey?: unknown;
  protocol: 'v3' | 'v4';
  dex: DexId;
  baseToken: string;
  baseAmountRaw: string;
  quoteToken: string;
  quoteLeftRaw: string;
  carriedBasisUsd: number;
  withdrawnUsd: number;
  feesUsd: number;
  filled: number;
  askWidthPercent: number;
  askWidthMode: AskWidthMode;
  askResolvedWidthPercent: number | null;
  askAnchorTick: number | null;
  label: string | null;
  tpSlEnabled: boolean;
  tpPercent: number | null;
  slPercent: number | null;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

function mapPendingFlip(r: PendingFlipRow): PendingFlip {
  return {
    id: r.id,
    chainId: r.chain_id,
    flipGroupId: r.flip_group_id,
    generation: r.generation,
    fromLadderId: r.from_ladder_id,
    poolAddress: r.pool_address,
    poolId: r.pool_id,
    poolKey: r.pool_key,
    protocol: r.protocol === 'v4' ? 'v4' : 'v3',
    dex: isDexId(r.dex) ? r.dex : 'uniswap',
    baseToken: r.base_token,
    baseAmountRaw: r.base_amount_raw,
    quoteToken: r.quote_token,
    quoteLeftRaw: r.quote_left_raw,
    carriedBasisUsd: r.carried_basis_usd,
    withdrawnUsd: r.withdrawn_usd,
    feesUsd: r.fees_usd,
    filled: r.filled,
    askWidthPercent: r.ask_width_percent,
    askWidthMode: r.ask_width_mode === 'fixed' ? 'fixed' : 'mirror',
    askResolvedWidthPercent: r.ask_resolved_width_percent ?? null,
    askAnchorTick: r.ask_anchor_tick ?? null,
    label: r.label ?? null,
    tpSlEnabled: !!r.tp_sl_enabled,
    tpPercent: r.tp_percent ?? null,
    slPercent: r.sl_percent ?? null,
    attempts: r.attempts,
    lastError: r.last_error ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Park a flip whose ask mint failed, so a button or the watcher can resume it. */
export function recordPendingFlip(
  p: Omit<PendingFlip, 'id' | 'attempts' | 'lastError' | 'createdAt' | 'updatedAt'> & {
    lastError?: string;
  },
): PendingFlip {
  const s = load();
  if (!s.pending_flips) s.pending_flips = [];
  const now = Date.now();
  const row: PendingFlipRow = {
    id: `pf_${p.fromLadderId}_${now.toString(36)}`,
    chain_id: p.chainId,
    flip_group_id: p.flipGroupId,
    generation: p.generation,
    from_ladder_id: p.fromLadderId,
    pool_address: p.poolAddress,
    pool_id: p.poolId,
    pool_key: p.poolKey,
    protocol: p.protocol,
    dex: p.dex,
    base_token: p.baseToken,
    base_amount_raw: p.baseAmountRaw,
    quote_token: p.quoteToken,
    quote_left_raw: p.quoteLeftRaw,
    carried_basis_usd: p.carriedBasisUsd,
    withdrawn_usd: p.withdrawnUsd,
    fees_usd: p.feesUsd,
    filled: p.filled,
    ask_width_percent: p.askWidthPercent,
    ask_width_mode: p.askWidthMode,
    ask_resolved_width_percent: p.askResolvedWidthPercent ?? undefined,
    ask_anchor_tick: p.askAnchorTick ?? undefined,
    label: p.label,
    tp_sl_enabled: p.tpSlEnabled,
    tp_percent: p.tpPercent,
    sl_percent: p.slPercent,
    attempts: 0,
    last_error: p.lastError,
    created_at: now,
    updated_at: now,
  };
  s.pending_flips.push(row);
  persist();
  return mapPendingFlip(row);
}

/** Pending flips awaiting an ask mint, oldest first. */
export function listPendingFlips(chainId?: SupportedChainId | null): PendingFlip[] {
  const s = load();
  return (s.pending_flips ?? [])
    .filter((r) => chainId == null || r.chain_id === chainId)
    .map(mapPendingFlip)
    .sort((a, b) => a.createdAt - b.createdAt);
}

export function getPendingFlip(id: string): PendingFlip | null {
  const s = load();
  const row = (s.pending_flips ?? []).find((r) => r.id === id);
  return row ? mapPendingFlip(row) : null;
}

/** Note a failed resume so the watcher can back off instead of hammering. */
export function markPendingFlipAttempt(id: string, error: string): void {
  const s = load();
  const row = (s.pending_flips ?? []).find((r) => r.id === id);
  if (!row) return;
  row.attempts += 1;
  row.last_error = error.slice(0, 320);
  row.updated_at = Date.now();
  persist();
}

/** Drop a pending flip once its ask ladder is minted (or the user gives up on it). */
export function clearPendingFlip(id: string): void {
  const s = load();
  if (!s.pending_flips) return;
  const before = s.pending_flips.length;
  s.pending_flips = s.pending_flips.filter((r) => r.id !== id);
  if (s.pending_flips.length !== before) persist();
}

/** Flip history for one lineage, oldest first. */
export function listFlips(
  chainId: SupportedChainId | null,
  flipGroupId: string,
): FlipRecord[] {
  const s = load();
  return (s.flips ?? [])
    .filter(
      (f) => f.flip_group_id === flipGroupId && (chainId == null || f.chain_id === chainId),
    )
    .map((f) => ({
      chainId: f.chain_id,
      flipGroupId: f.flip_group_id,
      generation: f.generation,
      fromLadderId: f.from_ladder_id,
      toLadderId: f.to_ladder_id,
      withdrawnUsd: f.withdrawn_usd,
      feesUsd: f.fees_usd,
      carriedBasisUsd: f.carried_basis_usd,
      baseAmountRaw: f.base_amount_raw,
      baseToken: f.base_token,
      quoteLeftRaw: f.quote_left_raw,
      quoteToken: f.quote_token,
      filled: f.filled,
      createdAt: f.created_at,
    }))
    .sort((a, b) => a.generation - b.generation);
}

/**
 * Stamp a flip lineage onto an existing ladder. Generation-0 ladders are minted
 * without one — the group id only becomes meaningful at the first flip, and
 * back-filling it there keeps the original mint path untouched.
 */
export function setLadderFlipLineage(
  chainId: SupportedChainId,
  ladderId: string,
  lineage: { flipGroupId: string; generation: number; side: LadderSide },
): void {
  const s = load();
  let touched = false;
  for (const p of s.positions) {
    if (p.chain_id !== chainId || p.ladder_id !== ladderId) continue;
    p.flip_group_id = lineage.flipGroupId;
    p.generation = lineage.generation;
    p.side = lineage.side;
    touched = true;
  }
  if (touched) persist();
}

/** Every position in a flip lineage, oldest generation first. */
export function listFlipGroupPositions(
  chainId: SupportedChainId | null,
  flipGroupId: string,
  status: 'open' | 'closed' | 'all' = 'all',
): TrackedPosition[] {
  const s = load();
  return s.positions
    .filter((p) => {
      if (p.flip_group_id !== flipGroupId) return false;
      if (chainId != null && p.chain_id !== chainId) return false;
      if (status !== 'all' && p.status !== status) return false;
      return true;
    })
    .map(mapPositionRow)
    .sort(
      (a, b) => a.generation - b.generation || (a.rungIndex ?? 0) - (b.rungIndex ?? 0),
    );
}

/** The flip lineage a position belongs to, if any. */
export function getFlipLineageFor(
  chainId: SupportedChainId | null,
  tokenId: string,
): { flipGroupId: string; generation: number; side: LadderSide } | null {
  const row = findPositionRow(chainId, tokenId);
  if (!row?.flip_group_id) return null;
  return {
    flipGroupId: row.flip_group_id,
    generation: row.generation ?? 0,
    side: row.side === 'ask' ? 'ask' : 'bid',
  };
}

/** The ladder a position belongs to, if any. */
export function getLadderIdFor(
  chainId: SupportedChainId | null,
  tokenId: string,
): string | null {
  return findPositionRow(chainId, tokenId)?.ladder_id ?? null;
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

/**
 * Auto-close DB positions whose NFTs no longer exist on-chain (zombie cleanup).
 * @returns number of zombie positions that were marked closed.
 */
export function markZombieClosed(
  chainId: SupportedChainId,
  activeTokenIds: Set<string>,
): number {
  const s = load();
  let cleaned = 0;
  for (const p of s.positions) {
    if (
      p.chain_id === chainId &&
      p.status === 'open' &&
      !activeTokenIds.has(p.token_id)
    ) {
      p.status = 'closed';
      p.closed_at = Date.now();
      p.tp_sl_enabled = false;
      cleaned++;
    }
  }
  if (cleaned > 0) persist();
  return cleaned;
}

// ── Empty-shell tracking (v4 NFTs with liquidity=0) ──

/**
 * Mark a v4 NFT as empty-shell so it's skipped during future discovery scans.
 * These are NFTs held by the wallet but with zero liquidity (closed but not burned).
 */
export function markEmptyShell(
  chainId: SupportedChainId,
  tokenId: string,
): void {
  const s = load();
  if (!s.v4_empty_shells) s.v4_empty_shells = {};
  const key = String(chainId);
  if (!s.v4_empty_shells[key]) s.v4_empty_shells[key] = [];
  const list = s.v4_empty_shells[key]!;
  if (!list.includes(tokenId)) {
    list.push(tokenId);
    persist();
  }
}

/**
 * Get all known empty-shell v4 token IDs for a chain.
 */
export function getEmptyShells(chainId: SupportedChainId): Set<string> {
  const s = load();
  const key = String(chainId);
  return new Set(s.v4_empty_shells?.[key] ?? []);
}

/**
 * Remove a token from empty-shell tracking (e.g. it was reminted).
 */
export function clearEmptyShell(
  chainId: SupportedChainId,
  tokenId: string,
): void {
  const s = load();
  if (!s.v4_empty_shells) return;
  const key = String(chainId);
  const list = s.v4_empty_shells[key];
  if (!list) return;
  const idx = list.indexOf(tokenId);
  if (idx >= 0) {
    list.splice(idx, 1);
    persist();
  }
}

/**
 * Count tracked open + empty-shell positions for a chain.
 * This represents the total number of NFTs we expect the wallet to hold.
 * Used for balanceOf fast-path comparison.
 */
export function trackedNftCount(chainId: SupportedChainId): {
  open: number;
  emptyShells: number;
  total: number;
} {
  const s = load();
  const key = String(chainId);
  const open = s.positions.filter(
    (p) => p.chain_id === chainId && p.status === 'open',
  ).length;
  const emptyShells = s.v4_empty_shells?.[key]?.length ?? 0;
  return { open, emptyShells, total: open + emptyShells };
}
