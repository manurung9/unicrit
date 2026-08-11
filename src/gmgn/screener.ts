import type { Address } from 'viem';
import { CHAINS, type SupportedChainId } from '../config.js';
import {
  assertGmgnAddress,
  gmgnChainName,
  gmgnMarketTrending,
  type GmgnTrendingInterval,
  type GmgnTrendingToken,
} from './cli.js';

/** Valid intervals for market trending. */
export const SCREENER_INTERVALS = ['1m', '5m', '1h', '6h', '24h'] as const;
export type ScreenerInterval = (typeof SCREENER_INTERVALS)[number];

export function isScreenerInterval(v: unknown): v is ScreenerInterval {
  return (
    typeof v === 'string' &&
    (SCREENER_INTERVALS as readonly string[]).includes(v)
  );
}

export type ScreenerFilterPrefs = {
  screenerInterval: ScreenerInterval;
  screenerMinVolumeUsd: number;
  screenerMinKol: number;
  screenerMinTotalFee: number;
  screenerMinMcapUsd: number;
  screenerLimit: number;
};

export const DEFAULT_SCREENER_FILTERS: ScreenerFilterPrefs = {
  screenerInterval: '6h',
  screenerMinVolumeUsd: 300_000,
  screenerMinKol: 10,
  screenerMinTotalFee: 0.5,
  screenerMinMcapUsd: 500_000,
  screenerLimit: 20,
};

export type ScreenerToken = {
  address: Address;
  symbol: string;
  name: string;
  price: number;
  priceChangePct: number;
  volumeUsd: number;
  liquidityUsd: number;
  mcapUsd: number;
  holders: number;
  kol: number;
  /** total fees (native units) */
  totalFee: number;
  rank: number;
};

function num(v: unknown): number {
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * GMGN metadata is attacker-controlled. Strip control chars and HTML/Markdown
 * actives so a token name can never inject Telegram markup or argv content.
 */
export function sanitizeLabel(v: string | undefined, max = 32): string {
  if (!v) return '';
  return v
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[`*_\[\]()~>#+=|{}.!\\<>&]/g, '')
    .trim()
    .slice(0, max);
}

/** Escape for Telegram HTML parse_mode. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function usdCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '$0';
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}k`;
  return `$${n.toFixed(0)}`;
}

function pctFmt(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(1)}%`;
}

function mapToken(raw: GmgnTrendingToken, idx: number): ScreenerToken | null {
  let address: Address;
  try {
    address = assertGmgnAddress(raw.address, 'token');
  } catch {
    return null;
  }
  return {
    address,
    symbol: sanitizeLabel(raw.symbol, 16) || '???',
    name: sanitizeLabel(raw.name, 40) || 'Unknown',
    price: num(raw.price),
    priceChangePct: num(raw.price_change_percent ?? raw.price_change_percent1h),
    volumeUsd: num(raw.volume),
    liquidityUsd: num(raw.liquidity),
    mcapUsd: num(raw.market_cap),
    holders: Math.round(num(raw.holder_count)),
    kol: Math.round(num(raw.renowned_count)),
    totalFee: num(raw.gas_fee),
    rank: num(raw.rank) || idx + 1,
  };
}

export async function fetchScreenerTokens(
  chainId: SupportedChainId,
  prefs: ScreenerFilterPrefs,
): Promise<ScreenerToken[]> {
  const interval: GmgnTrendingInterval = isScreenerInterval(prefs.screenerInterval)
    ? prefs.screenerInterval
    : '6h';
  const limit = Math.min(100, Math.max(1, Math.round(prefs.screenerLimit || 20)));

  const rank = await gmgnMarketTrending({
    chainId,
    interval,
    limit: Math.max(limit, 50), // fetch a bit more; display limit applied after
    minVolumeUsd: prefs.screenerMinVolumeUsd,
    minMarketcapUsd: prefs.screenerMinMcapUsd,
    minRenownedCount: prefs.screenerMinKol,
    minGasFee: prefs.screenerMinTotalFee,
    orderBy: 'volume',
    direction: 'desc',
  });

  const out: ScreenerToken[] = [];
  for (let i = 0; i < rank.length; i++) {
    const t = mapToken(rank[i]!, i);
    if (t) out.push(t);
    if (out.length >= limit) break;
  }
  return out;
}

export function gmgnTokenUrl(chainId: SupportedChainId, address: Address): string {
  const chain = gmgnChainName(chainId);
  return `https://gmgn.ai/${chain}/token/${address}`;
}

export function formatFilterSummary(prefs: ScreenerFilterPrefs): string {
  const vol = usdCompact(prefs.screenerMinVolumeUsd);
  const mc = usdCompact(prefs.screenerMinMcapUsd);
  return (
    `${prefs.screenerInterval} · vol≥${vol} · KOL≥${prefs.screenerMinKol} · ` +
    `fees≥${prefs.screenerMinTotalFee} · mc≥${mc} · top ${prefs.screenerLimit}`
  );
}

/**
 * Rich HTML body for the screener list (Telegram parse_mode: HTML).
 * Uses bold, code, italic, links, and blockquotes for a clean card layout.
 */
export function formatScreenerHtml(
  chainId: SupportedChainId,
  prefs: ScreenerFilterPrefs,
  tokens: ScreenerToken[],
  page: number,
  pageSize: number,
): { text: string; page: number; totalPages: number; pageTokens: ScreenerToken[] } {
  const chain = CHAINS[chainId];
  const totalPages = Math.max(1, Math.ceil(tokens.length / pageSize));
  const p = Math.min(Math.max(0, page), totalPages - 1);
  const start = p * pageSize;
  const pageTokens = tokens.slice(start, start + pageSize);

  const filterLine = escapeHtml(formatFilterSummary(prefs));
  const header =
    `<b>📡 Screener</b> · <b>${escapeHtml(chain.name)}</b>\n` +
    `<i>${filterLine}</i>\n` +
    (tokens.length
      ? `<i>${tokens.length} match${tokens.length === 1 ? '' : 'es'}` +
        (totalPages > 1 ? ` · page ${p + 1}/${totalPages}` : '') +
        `</i>\n`
      : '');

  if (!pageTokens.length) {
    return {
      text:
        header +
        `\n<blockquote>No tokens match these filters.\n` +
        `Try lower vol/KOL/mcap or a longer interval.</blockquote>`,
      page: p,
      totalPages,
      pageTokens,
    };
  }

  const cards = pageTokens.map((t, i) => {
    const n = start + i + 1;
    const chg = t.priceChangePct;
    const chgEmoji = chg > 2 ? '🟢' : chg < -2 ? '🔴' : '⚪';
    const sym = escapeHtml(t.symbol);
    const name = escapeHtml(t.name);
    const url = gmgnTokenUrl(chainId, t.address);
    const ca = t.address;

    return (
      `<b>${n}. $${sym}</b>  ${chgEmoji} <b>${escapeHtml(pctFmt(chg))}</b>\n` +
      `<i>${name}</i>\n` +
      `💰 mc <b>${escapeHtml(usdCompact(t.mcapUsd))}</b> · ` +
      `vol <b>${escapeHtml(usdCompact(t.volumeUsd))}</b>\n` +
      `👥 KOL <b>${t.kol}</b> · holders ${t.holders.toLocaleString()} · ` +
      `fees <b>${t.totalFee.toFixed(2)}</b>\n` +
      `💧 liq ${escapeHtml(usdCompact(t.liquidityUsd))}\n` +
      `<code>${ca}</code>\n` +
      `<a href="${url}">Open on GMGN</a>`
    );
  });

  // Separate cards with a thin divider (blockquote groups poorly multi-card)
  const body = cards.join('\n┄┄┄┄┄┄┄┄┄┄\n');

  const footer =
    `\n\n<i>Tap 🚀 Mint to open the LP flow with that CA · filters via ⚙️</i>`;

  return {
    text: `${header}\n${body}${footer}`,
    page: p,
    totalPages,
    pageTokens,
  };
}
