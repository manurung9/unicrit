import { formatEther, type Address } from 'viem';
import { CHAINS, type SupportedChainId } from '../config.js';
import { getUserPrefs, listTrackedPositions, type UserPrefs } from '../db/index.js';
import { getNativeBalance } from '../chain/wrap.js';
import { gmgnTokenInfo } from '../gmgn/cli.js';
import {
  fetchScreenerTokens,
  formatFilterSummary,
  usdCompact,
  type ScreenerToken,
} from '../gmgn/screener.js';
import {
  analyzeWithDeepSeek,
  deepSeekConfigured,
  type DeepSeekDecision,
} from '../ai/deepseek.js';

type AutoConfig = {
  dryRun: boolean;
  enabled: boolean;
  maxCandidates: number;
  maxOpenPositions: number;
  maxSpendNative: number;
  minNativeReserve: number;
  minScore: number;
  minLiquidityUsd: number;
  minVolumeUsd: number;
  minKol: number;
  minTotalFee: number;
  minMcapUsd: number;
  maxMcapUsd: number;
  maxTop10Rate: number;
  maxBundlerRate: number;
  maxBotDegenRate: number;
  maxAbsChangePct: number;
};

type ExtraMetrics = {
  top10Rate: number;
  bundlerRate: number;
  botDegenRate: number;
  entrapmentRatio: number;
  holderCount: number;
  buyVolume1h: number;
  sellVolume1h: number;
  creatorClose: boolean;
};

type CandidateReport = {
  token: ScreenerToken;
  metrics: ExtraMetrics | null;
  hardPass: boolean;
  hardReasons: string[];
  localScore: number;
  ai: DeepSeekDecision | null;
  finalAction: 'skip' | 'watch' | 'would-enter';
};

function envBool(key: string, fallback: boolean): boolean {
  const v = process.env[key]?.trim().toLowerCase();
  if (!v) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v);
}

function envNum(key: string, fallback: number): number {
  const n = Number(process.env[key]?.trim());
  return Number.isFinite(n) ? n : fallback;
}

function autoConfig(): AutoConfig {
  return {
    dryRun: envBool('AUTO_TRADE_DRY_RUN', true),
    enabled: envBool('AUTO_TRADE_ENABLED', false),
    maxCandidates: Math.min(10, Math.max(1, Math.round(envNum('AUTO_MAX_CANDIDATES', 5)))),
    maxOpenPositions: Math.max(0, Math.round(envNum('AUTO_MAX_OPEN_POSITIONS', 1))),
    maxSpendNative: envNum('AUTO_MAX_SPEND_ETH', 0.003),
    minNativeReserve: envNum('AUTO_MIN_NATIVE_RESERVE', 0.02),
    minScore: Math.max(0, Math.min(100, Math.round(envNum('AUTO_MIN_SCORE', 80)))),
    minLiquidityUsd: envNum('AUTO_MIN_LIQUIDITY_USD', 250_000),
    minVolumeUsd: envNum('AUTO_MIN_VOLUME_USD', 300_000),
    minKol: Math.max(0, Math.round(envNum('AUTO_MIN_KOL', 10))),
    minTotalFee: envNum('AUTO_MIN_TOTAL_FEE', 0.5),
    minMcapUsd: envNum('AUTO_MIN_MCAP_USD', 500_000),
    maxMcapUsd: envNum('AUTO_MAX_MCAP_USD', 50_000_000),
    maxTop10Rate: envNum('AUTO_MAX_TOP10_RATE', 0.25),
    maxBundlerRate: envNum('AUTO_MAX_BUNDLER_RATE', 0.12),
    maxBotDegenRate: envNum('AUTO_MAX_BOT_DEGEN_RATE', 0.35),
    maxAbsChangePct: envNum('AUTO_MAX_ABS_CHANGE_PCT', 60),
  };
}

function num(v: unknown): number {
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function pct(v: unknown): number {
  const n = num(v);
  return n > 1 ? n / 100 : n;
}

function clamp(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

async function loadExtraMetrics(
  chainId: SupportedChainId,
  token: ScreenerToken,
): Promise<ExtraMetrics | null> {
  try {
    const info = await gmgnTokenInfo(chainId, token.address);
    const raw = info as unknown as {
      stat?: Record<string, unknown>;
      dev?: Record<string, unknown>;
      price?: Record<string, unknown>;
    };
    return {
      top10Rate: pct(raw.stat?.top_10_holder_rate ?? raw.dev?.top_10_holder_rate),
      bundlerRate: pct(raw.stat?.top_bundler_trader_percentage),
      botDegenRate: pct(raw.stat?.top_bot_degen_percentage),
      entrapmentRatio: pct(raw.stat?.top_entrapment_trader_percentage),
      holderCount: Math.round(num(raw.stat?.holder_count ?? info.holder_count)),
      buyVolume1h: num(raw.price?.buy_volume_1h),
      sellVolume1h: num(raw.price?.sell_volume_1h),
      creatorClose: Boolean(raw.dev?.creator_close),
    };
  } catch {
    return null;
  }
}

function hardGuardReasons(
  token: ScreenerToken,
  metrics: ExtraMetrics | null,
  cfg: AutoConfig,
  runtime: { openCount: number; nativeBalance: number },
): string[] {
  const out: string[] = [];
  if (runtime.openCount >= cfg.maxOpenPositions) {
    out.push(`open positions ${runtime.openCount}/${cfg.maxOpenPositions}`);
  }
  if (runtime.nativeBalance < cfg.maxSpendNative + cfg.minNativeReserve) {
    out.push(
      `native balance ${runtime.nativeBalance.toFixed(4)} < spend+reserve ` +
        `${(cfg.maxSpendNative + cfg.minNativeReserve).toFixed(4)}`,
    );
  }
  if (token.liquidityUsd < cfg.minLiquidityUsd) out.push(`liq < ${usdCompact(cfg.minLiquidityUsd)}`);
  if (token.volumeUsd < cfg.minVolumeUsd) out.push(`vol < ${usdCompact(cfg.minVolumeUsd)}`);
  if (token.kol < cfg.minKol) out.push(`KOL < ${cfg.minKol}`);
  if (token.totalFee < cfg.minTotalFee) out.push(`fee < ${cfg.minTotalFee}`);
  if (token.mcapUsd < cfg.minMcapUsd) out.push(`mcap < ${usdCompact(cfg.minMcapUsd)}`);
  if (cfg.maxMcapUsd > 0 && token.mcapUsd > cfg.maxMcapUsd) {
    out.push(`mcap > ${usdCompact(cfg.maxMcapUsd)}`);
  }
  if (Math.abs(token.priceChangePct) > cfg.maxAbsChangePct) {
    out.push(`move ${token.priceChangePct.toFixed(1)}% too large`);
  }
  if (!metrics) {
    out.push('GMGN detail unavailable');
    return out;
  }
  if (metrics.top10Rate > cfg.maxTop10Rate) out.push(`top10 ${(metrics.top10Rate * 100).toFixed(1)}%`);
  if (metrics.bundlerRate > cfg.maxBundlerRate) {
    out.push(`bundler ${(metrics.bundlerRate * 100).toFixed(1)}%`);
  }
  if (metrics.botDegenRate > cfg.maxBotDegenRate) {
    out.push(`bot ${(metrics.botDegenRate * 100).toFixed(1)}%`);
  }
  if (metrics.creatorClose) out.push('creator closed');
  return out;
}

function localScore(token: ScreenerToken, metrics: ExtraMetrics | null, hardReasons: string[]): number {
  let score = 50;
  score += Math.min(15, token.liquidityUsd / 500_000);
  score += Math.min(12, token.volumeUsd / 250_000);
  score += Math.min(10, token.kol / 10);
  score += Math.min(8, token.totalFee);
  score -= Math.min(12, Math.abs(token.priceChangePct) / 5);
  if (metrics) {
    score -= metrics.top10Rate * 30;
    score -= metrics.bundlerRate * 45;
    score -= metrics.botDegenRate * 20;
    score -= metrics.entrapmentRatio * 10;
    if (metrics.buyVolume1h > 0 || metrics.sellVolume1h > 0) {
      const sellRatio = metrics.sellVolume1h / Math.max(1, metrics.buyVolume1h + metrics.sellVolume1h);
      score -= sellRatio > 0.6 ? 8 : 0;
    }
  } else {
    score -= 15;
  }
  score -= hardReasons.length * 12;
  return clamp(score);
}

function finalAction(
  cfg: AutoConfig,
  hardPass: boolean,
  local: number,
  ai: DeepSeekDecision | null,
): CandidateReport['finalAction'] {
  if (!hardPass) return 'skip';
  if (!deepSeekConfigured()) return local >= cfg.minScore ? 'watch' : 'skip';
  if (!ai) return 'watch';
  if (ai.action === 'enter' && ai.score >= cfg.minScore && local >= cfg.minScore) {
    return 'would-enter';
  }
  if (ai.action === 'watch' || ai.score >= Math.max(60, cfg.minScore - 15)) return 'watch';
  return 'skip';
}

function summarizeCandidate(c: CandidateReport, i: number): string {
  const t = c.token;
  const m = c.metrics;
  const ai = c.ai;
  const action =
    c.finalAction === 'would-enter' ? 'WOULD ENTER' : c.finalAction === 'watch' ? 'WATCH' : 'SKIP';
  const top10 = m ? `${(m.top10Rate * 100).toFixed(1)}%` : 'n/a';
  const bundler = m ? `${(m.bundlerRate * 100).toFixed(1)}%` : 'n/a';
  const reasons = c.hardReasons.length ? c.hardReasons.join('; ') : 'guards pass';
  const aiLine = ai
    ? `AI ${ai.action} ${ai.score}: ${ai.reason}`
    : deepSeekConfigured()
      ? 'AI unavailable'
      : 'AI off; local guards only';
  return (
    `${i + 1}. $${t.symbol} ${action} · local ${c.localScore}` +
    `${ai ? ` · ai ${ai.score}` : ''}\n` +
    `   MC ${usdCompact(t.mcapUsd)} · Vol ${usdCompact(t.volumeUsd)} · Liq ${usdCompact(t.liquidityUsd)} · KOL ${t.kol} · Fee ${t.totalFee.toFixed(2)}\n` +
    `   chg ${t.priceChangePct.toFixed(1)}% · top10 ${top10} · bundler ${bundler}\n` +
    `   ${reasons}\n` +
    `   ${aiLine}\n` +
    `   CA ${t.address}`
  );
}

export async function buildAutoScreenerReport(userId: number): Promise<string> {
  const cfg = autoConfig();
  const prefs: UserPrefs = getUserPrefs(userId);
  const chain = CHAINS[prefs.chainId];
  const [tokens, nativeRaw] = await Promise.all([
    fetchScreenerTokens(prefs.chainId, prefs),
    getNativeBalance(prefs.chainId),
  ]);
  const nativeBalance = Number(formatEther(nativeRaw));
  const openCount = listTrackedPositions(prefs.chainId, 'open').length;
  const top = tokens.slice(0, cfg.maxCandidates);

  if (!top.length) {
    return (
      `Auto dry-run (${chain.name})\n` +
      `${formatFilterSummary(prefs)}\n\n` +
      `No screener candidates. No trade.`
    );
  }

  const metrics = await Promise.all(top.map((t) => loadExtraMetrics(prefs.chainId, t)));
  const aiPayload = top.map((t, i) => ({
    address: t.address,
    symbol: t.symbol,
    priceChangePct: t.priceChangePct,
    mcapUsd: t.mcapUsd,
    volumeUsd: t.volumeUsd,
    liquidityUsd: t.liquidityUsd,
    kol: t.kol,
    totalFee: t.totalFee,
    metrics: metrics[i],
  }));
  let ai: DeepSeekDecision[] = [];
  let aiError = '';
  if (deepSeekConfigured()) {
    try {
      ai = await analyzeWithDeepSeek({
        chain: chain.name,
        settings: {
          dryRun: cfg.dryRun,
          maxSpendNative: cfg.maxSpendNative,
          minNativeReserve: cfg.minNativeReserve,
          maxOpenPositions: cfg.maxOpenPositions,
          openCount,
          nativeBalance,
        },
        candidates: aiPayload,
      });
    } catch (e) {
      aiError = e instanceof Error ? e.message : String(e);
    }
  }
  const aiByAddress = new Map(ai.map((d) => [d.address.toLowerCase(), d]));

  const reports: CandidateReport[] = top.map((token, i) => {
    const hardReasons = hardGuardReasons(token, metrics[i] ?? null, cfg, {
      openCount,
      nativeBalance,
    });
    const local = localScore(token, metrics[i] ?? null, hardReasons);
    const aiDecision = aiByAddress.get(token.address.toLowerCase()) ?? null;
    const hardPass = hardReasons.length === 0;
    return {
      token,
      metrics: metrics[i] ?? null,
      hardPass,
      hardReasons,
      localScore: local,
      ai: aiDecision,
      finalAction: finalAction(cfg, hardPass, local, aiDecision),
    };
  });

  const mode = cfg.enabled && !cfg.dryRun ? 'LIVE DISABLED IN COMMAND' : 'DRY-RUN';
  const header =
    `Auto screener ${mode} · ${chain.name}\n` +
    `${formatFilterSummary(prefs)}\n` +
    `DeepSeek: ${deepSeekConfigured() ? 'ON' : 'OFF'}${aiError ? ` (${aiError.slice(0, 120)})` : ''}\n` +
    `Open: ${openCount}/${cfg.maxOpenPositions} · native ${nativeBalance.toFixed(5)} ${chain.nativeSymbol} · max spend ${cfg.maxSpendNative}\n` +
    `No transaction is sent by /auto.\n\n`;

  const body = reports.map(summarizeCandidate).join('\n\n');
  return (header + body).slice(0, 3900);
}
