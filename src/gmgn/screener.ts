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
 * Telegram **Rich Message** HTML for the screener (Bot API 10.1+).
 * Uses real `<table bordered striped>`, headings, blockquote, details.
 * Send via `sendRichMessage` / `editMessageText({ html })` — not parse_mode HTML.
 *
 * @see https://core.telegram.org/bots/api (Rich HTML style · InputRichMessage)
 */
export function formatScreenerRichHtml(
  chainId: SupportedChainId,
  prefs: ScreenerFilterPrefs,
  tokens: ScreenerToken[],
  page: number,
  pageSize: number,
): { html: string; page: number; totalPages: number; pageTokens: ScreenerToken[] } {
  const chain = CHAINS[chainId];
  const totalPages = Math.max(1, Math.ceil(tokens.length / pageSize));
  const p = Math.min(Math.max(0, page), totalPages - 1);
  const start = p * pageSize;
  const pageTokens = tokens.slice(start, start + pageSize);

  const filterLine = escapeHtml(formatFilterSummary(prefs));
  const pageNote = tokens.length
    ? `${tokens.length} match${tokens.length === 1 ? '' : 'es'}` +
      (totalPages > 1 ? ` · page ${p + 1}/${totalPages}` : '')
    : 'no matches';

  if (!pageTokens.length) {
    return {
      html:
        `<h2>📡 Screener · ${escapeHtml(chain.name)}</h2>` +
        `<blockquote>${filterLine}</blockquote>` +
        `<p><i>${escapeHtml(pageNote)}</i></p>` +
        `<p>No tokens match these filters. Try lower vol/KOL/mcap or a longer interval.</p>` +
        `<footer>⚙️ Filters · 🔄 Refresh</footer>`,
      page: p,
      totalPages,
      pageTokens,
    };
  }

  // Native rich-message table (cells = inline formatting only)
  const headerRow =
    `<tr>` +
    `<th align="center">#</th>` +
    `<th align="left">Token</th>` +
    `<th align="right">Chg</th>` +
    `<th align="right">MC</th>` +
    `<th align="right">Vol</th>` +
    `<th align="right">KOL</th>` +
    `<th align="right">Fees</th>` +
    `<th align="right">Liq</th>` +
    `</tr>`;

  const dataRows = pageTokens
    .map((t, i) => {
      const n = start + i + 1;
      const chg = t.priceChangePct;
      const chgStr = escapeHtml(pctFmt(chg));
      // mark green/red with unicode (table cells can't use block color)
      const chgCell =
        chg > 2
          ? `<b>${chgStr}</b>`
          : chg < -2
            ? `<s>${chgStr}</s>`
            : chgStr;
      const sym = escapeHtml(t.symbol);
      const url = gmgnTokenUrl(chainId, t.address);
      return (
        `<tr>` +
        `<td align="center">${n}</td>` +
        `<td align="left"><a href="${url}"><b>$${sym}</b></a></td>` +
        `<td align="right">${chgCell}</td>` +
        `<td align="right">${escapeHtml(usdCompact(t.mcapUsd))}</td>` +
        `<td align="right">${escapeHtml(usdCompact(t.volumeUsd))}</td>` +
        `<td align="right"><b>${t.kol}</b></td>` +
        `<td align="right">${t.totalFee >= 10 ? t.totalFee.toFixed(1) : t.totalFee.toFixed(2)}</td>` +
        `<td align="right">${escapeHtml(usdCompact(t.liquidityUsd))}</td>` +
        `</tr>`
      );
    })
    .join('');

  const caption = escapeHtml(
    `${chain.name} · ${prefs.screenerInterval} · ${pageNote}`,
  );

  // Collapsible CA list (copy-paste) under the table
  const caItems = pageTokens
    .map((t, i) => {
      const n = start + i + 1;
      const sym = escapeHtml(t.symbol);
      return `<li><b>${n}. $${sym}</b> · <code>${t.address}</code></li>`;
    })
    .join('');

  const html =
    `<h2>📡 Screener · ${escapeHtml(chain.name)}</h2>` +
    `<blockquote>${filterLine}</blockquote>` +
    `<table bordered striped>` +
    `<caption>${caption}</caption>` +
    headerRow +
    dataRows +
    `</table>` +
    `<details>` +
    `<summary>Contract addresses (tap to expand)</summary>` +
    `<ol start="${start + 1}">${caItems}</ol>` +
    `</details>` +
    `<hr/>` +
    `<footer>🚀 Mint buttons below · ⚙️ Filters · 🔄 Refresh · links open GMGN</footer>`;

  return { html, page: p, totalPages, pageTokens };
}

/** @deprecated use formatScreenerRichHtml — kept for any plain-HTML callers */
export function formatScreenerHtml(
  chainId: SupportedChainId,
  prefs: ScreenerFilterPrefs,
  tokens: ScreenerToken[],
  page: number,
  pageSize: number,
): { text: string; page: number; totalPages: number; pageTokens: ScreenerToken[] } {
  const r = formatScreenerRichHtml(chainId, prefs, tokens, page, pageSize);
  return { text: r.html, page: r.page, totalPages: r.totalPages, pageTokens: r.pageTokens };
}

/** Rich HTML for the filters panel. */
export function formatScreenerFiltersRichHtml(
  chainId: SupportedChainId,
  prefs: ScreenerFilterPrefs,
): string {
  const chain = CHAINS[chainId];
  const summary = escapeHtml(formatFilterSummary(prefs));
  return (
    `<h2>⚙️ Screener filters</h2>` +
    `<p><b>${escapeHtml(chain.name)}</b> · active chain from /settings</p>` +
    `<blockquote>${summary}</blockquote>` +
    `<table bordered striped>` +
    `<caption>Current thresholds</caption>` +
    `<tr><th align="left">Field</th><th align="right">Value</th><th align="left">Meaning</th></tr>` +
    `<tr><td>Interval</td><td align="right"><b>${escapeHtml(prefs.screenerInterval)}</b></td>` +
    `<td>GMGN trending window</td></tr>` +
    `<tr><td>Min volume</td><td align="right"><b>${escapeHtml(usdCompact(prefs.screenerMinVolumeUsd))}</b></td>` +
    `<td>USD over interval</td></tr>` +
    `<tr><td>Min KOL</td><td align="right"><b>${prefs.screenerMinKol}</b></td>` +
    `<td>renowned wallets</td></tr>` +
    `<tr><td>Min fees</td><td align="right"><b>${prefs.screenerMinTotalFee}</b></td>` +
    `<td>native total_fee</td></tr>` +
    `<tr><td>Min mcap</td><td align="right"><b>${escapeHtml(usdCompact(prefs.screenerMinMcapUsd))}</b></td>` +
    `<td>market cap USD</td></tr>` +
    `<tr><td>Limit</td><td align="right"><b>${prefs.screenerLimit}</b></td>` +
    `<td>max rows fetched</td></tr>` +
    `</table>` +
    `<footer>Tap a value below to edit · then Run screener</footer>`
  );
}
