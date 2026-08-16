/**
 * Experimental TP/SL watcher.
 *
 * - Global toggle: settings tpSlEnabled
 * - Per-position: /tp #id (optional tp% sl%)
 * - Every POLL_MS: compute PnL for enrolled open positions
 * - On hit: notify → wait CONFIRM_MS → recheck; if still hit → close
 */
import type { Bot } from 'grammy';
import { config, CHAINS, type SupportedChainId, isSupportedChainId } from '../config.js';
import {
  DEFAULT_PREFS,
  listPrefsWithAutoFlipEnabled,
  listOpenBidLadders,
  listPrefsWithTpSlEnabled,
  listTpSlEnrolledPositions,
  markClosed,
  recordLedger,
  setPositionTpSl,
  listLadderPositions,
  type PositionTpSl,
} from '../db/index.js';
import { closeLadder, closePosition } from '../chain/close.js';
import { formatPositionLine, getPosition, listPositionsFast } from '../chain/positions.js';
import { computePositionPnl } from '../pnl/compute.js';
import { computeLadderFill } from '../chain/flip.js';
import { executeFlipLadder, resumeAllPendingFlips } from './flipService.js';
import { formatUsd } from '../price/dexscreener.js';

const POLL_MS = 30_000;
const CONFIRM_MS = 5_000;

type TriggerKind = 'tp' | 'sl';

type Pending = {
  key: string;
  kind: TriggerKind;
  pnlPct: number;
  at: number;
};

const pending = new Map<string, Pending>();
/** Prevent concurrent close of same position */
const closing = new Set<string>();

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/**
 * One thing the watcher can trigger on. A bid-ask ladder is a single unit holding all its
 * rungs: PnL is measured across the whole ladder and closing takes every rung at once.
 * Evaluating rungs separately would fire on a rung that reads -100% simply because the
 * market has not reached it yet, and close one leg out of the shape.
 */
type Unit = {
  key: string;
  chainId: number;
  ladderId: string | null;
  protocol: 'v3' | 'v4';
  dex: import('../config.js').DexId;
  tokenIds: string[];
  head: PositionTpSl;
};

function unitKey(p: Pick<PositionTpSl, 'chainId' | 'tokenId' | 'ladderId'>): string {
  return `${p.chainId}:${p.ladderId ?? p.tokenId}`;
}

function unitsFor(enrolled: PositionTpSl[]): Unit[] {
  const out: Unit[] = [];
  const seen = new Set<string>();
  for (const p of enrolled) {
    const key = unitKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    const tokenIds = p.ladderId
      ? listLadderPositions(p.chainId as SupportedChainId, p.ladderId, 'open').map((r) => r.tokenId)
      : [p.tokenId];
    out.push({
      key,
      chainId: p.chainId,
      ladderId: p.ladderId,
      protocol: p.protocol,
      dex: p.dex ?? 'uniswap',
      tokenIds: tokenIds.length > 0 ? tokenIds : [p.tokenId],
      head: p,
    });
  }
  return out;
}

/** Label a unit for notifications: "PEPE" or "PEPE (5 rungs)". */
function unitLabel(u: Unit, label: string): string {
  return u.ladderId ? `${label} (${u.tokenIds.length} rungs)` : `${label} #${u.tokenIds[0]}`;
}

function resolveLevels(
  p: PositionTpSl,
): { tp: number; sl: number } {
  // Prefer any prefs with watcher on; else defaults
  const users = listPrefsWithTpSlEnabled();
  const base = users[0]?.prefs ?? DEFAULT_PREFS;
  const tp = p.tpPercent != null && p.tpPercent > 0 ? p.tpPercent : base.tpPercent;
  const sl = p.slPercent != null && p.slPercent > 0 ? p.slPercent : base.slPercent;
  return { tp, sl };
}

function classify(
  pnlPct: number | null,
  tp: number,
  sl: number,
): TriggerKind | null {
  if (pnlPct == null || !Number.isFinite(pnlPct)) return null;
  if (pnlPct >= tp) return 'tp';
  if (pnlPct <= -sl) return 'sl';
  return null;
}

async function notifyAll(bot: Bot, text: string): Promise<void> {
  const ids = [...config.allowedUserIds];
  for (const uid of ids) {
    try {
      await bot.api.sendMessage(uid, text, {
        link_preview_options: { is_disabled: true },
      });
    } catch (e) {
      console.warn('[tpsl] notify', uid, e instanceof Error ? e.message : e);
    }
  }
}

async function measurePnl(
  chainId: SupportedChainId,
  tokenId: string,
  protocol: 'v3' | 'v4',
  dex: import('../config.js').DexId = 'uniswap',
): Promise<{
  pnlPct: number | null;
  pnlUsd: number;
  depositsUsd: number;
  label: string;
} | null> {
  try {
    let live = null as Awaited<ReturnType<typeof getPosition>>;
    if (protocol === 'v4') {
      const { getV4Position } = await import('../chain/v4.js');
      live = await getV4Position(chainId, BigInt(tokenId));
    } else {
      live = await getPosition(chainId, BigInt(tokenId), dex);
    }
    if (!live) return null;
    // Price-correct via format path
    await formatPositionLine(live);
    const pnl = await computePositionPnl(chainId, tokenId, live);
    const label =
      live.symbol0 && live.symbol1
        ? !['WETH', 'WBNB', 'USDC', 'USDG', 'USDT'].includes(live.symbol0.toUpperCase())
          ? live.symbol0
          : !['WETH', 'WBNB', 'USDC', 'USDG', 'USDT'].includes(live.symbol1.toUpperCase())
            ? live.symbol1
            : `#${tokenId}`
        : `#${tokenId}`;
    return {
      pnlPct: pnl.pnlPct,
      pnlUsd: pnl.pnlUsd,
      depositsUsd: pnl.depositsUsd,
      label,
    };
  } catch (e) {
    console.warn(
      `[tpsl] measure ${chainId}:${tokenId}`,
      e instanceof Error ? e.message : e,
    );
    return null;
  }
}

/**
 * PnL for a whole unit. Sums the USD figures across rungs and recomputes the percentage
 * from summed deposits — averaging per-rung percentages would be meaningless, since an
 * unfilled far rung sits at ~0% while a filled near rung is deeply negative.
 */
async function measureUnit(
  u: Unit,
): Promise<{ pnlPct: number | null; pnlUsd: number; label: string } | null> {
  const chainId = u.chainId as SupportedChainId;
  if (!isSupportedChainId(chainId)) return null;

  let depositsUsd = 0;
  let pnlUsd = 0;
  let label = `#${u.tokenIds[0]}`;
  let found = 0;

  for (const tokenId of u.tokenIds) {
    const m = await measurePnl(chainId, tokenId, u.protocol, u.dex);
    if (!m) continue;
    found += 1;
    depositsUsd += m.depositsUsd;
    pnlUsd += m.pnlUsd;
    label = m.label;
  }

  // Every rung gone — the caller unenrolls the unit.
  if (found === 0) return null;

  return {
    pnlPct: depositsUsd > 1e-6 ? (pnlUsd / depositsUsd) * 100 : null,
    pnlUsd,
    label: unitLabel(u, label),
  };
}

async function executeClose(
  bot: Bot,
  u: Unit,
  kind: TriggerKind,
  pnlPct: number,
  pnlUsd: number,
  label: string,
): Promise<void> {
  const key = u.key;
  if (closing.has(key)) return;
  closing.add(key);
  try {
    const chainId = u.chainId as SupportedChainId;
    if (!isSupportedChainId(chainId)) throw new Error(`bad chain ${u.chainId}`);

    await notifyAll(
      bot,
      `🔒 TP/SL confirmed — closing ${label} [${u.protocol}]\n` +
        `${kind.toUpperCase()} · PnL ${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}% (${formatUsd(pnlUsd)})`,
    );

    const record = (tokenId: string, r: { withdrawalUsd: number; feesPortionUsd: number; amount0Human: number; amount1Human: number; hash: string }) => {
      recordLedger({
        chainId,
        tokenId,
        kind: 'withdrawal',
        usd: r.withdrawalUsd - r.feesPortionUsd,
        amountHuman: r.amount0Human + r.amount1Human,
        txHash: r.hash,
      });
      if (r.feesPortionUsd > 0) {
        recordLedger({ chainId, tokenId, kind: 'fee_claim', usd: r.feesPortionUsd, txHash: r.hash });
      }
      markClosed(chainId, tokenId);
    };

    let received0 = 0;
    let received1 = 0;
    let withdrawalUsd = 0;
    let symbol0 = '';
    let symbol1 = '';
    let txLink = '';

    if (u.ladderId) {
      // Every rung, sequentially — a partial close leaves the ladder unbalanced, so a
      // failure is surfaced rather than reported as success.
      const res = await closeLadder(
        chainId,
        u.ladderId,
        u.tokenIds.map((id) => ({ tokenId: BigInt(id), protocol: u.protocol, dex: u.dex })),
      );
      for (const c of res.closed) record(c.tokenId.toString(), { ...c, hash: c.hash });
      received0 = res.closed.reduce((a, c) => a + c.amount0Human, 0);
      received1 = res.closed.reduce((a, c) => a + c.amount1Human, 0);
      withdrawalUsd = res.withdrawalUsd;
      symbol0 = res.closed[0]?.symbol0 ?? '';
      symbol1 = res.closed[0]?.symbol1 ?? '';
      txLink = res.closed[res.closed.length - 1]?.txLink ?? '';
      if (res.failed.length > 0) {
        throw new Error(
          `closed ${res.closed.length}/${u.tokenIds.length} rungs — still open: ` +
            res.failed.map((f) => `#${f.tokenId} (${f.error})`).join('; '),
        );
      }
    } else {
      const r = await closePosition(chainId, BigInt(u.tokenIds[0]), u.protocol, u.dex);
      record(u.tokenIds[0], { ...r, hash: r.hash });
      received0 = r.amount0Human;
      received1 = r.amount1Human;
      withdrawalUsd = r.withdrawalUsd;
      symbol0 = r.symbol0;
      symbol1 = r.symbol1;
      txLink = r.txLink;
    }

    for (const id of u.tokenIds) setPositionTpSl(chainId, id, { enabled: false });

    await notifyAll(
      bot,
      `✅ TP/SL closed ${label} [${kind.toUpperCase()}]\n` +
        `Received ~${received0.toFixed(6)} ${symbol0} + ${received1.toFixed(6)} ${symbol1}\n` +
        `~${formatUsd(withdrawalUsd)}\n` +
        `tx: ${txLink}\n` +
        `_(leftover tokens: /tokens if needed)_`,
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[tpsl] close failed', key, msg);
    await notifyAll(
      bot,
      `❌ TP/SL close failed ${label}:\n${msg.slice(0, 400)}\n` +
        `Watching continues — fix or /tp #${u.tokenIds[0]} off`,
    );
  } finally {
    closing.delete(key);
    pending.delete(key);
  }
}

/** ladders already flipped or in flight, so a slow flip is not started twice */
const flipping = new Set<string>();

/**
 * Auto-flip pass: flip bid ladders that have filled past the user's threshold.
 *
 * Runs independently of TP/SL enrollment — auto-flip is a property of the ladder shape,
 * not of a stop level, and a user may well want one without the other. Off by default.
 */
async function autoFlipPass(bot: Bot): Promise<void> {
  const users = listPrefsWithAutoFlipEnabled();
  if (!users.length) return;

  // One flip per ladder regardless of how many users have it on; prefs come from the
  // first user watching that chain.
  const byChain = new Map<SupportedChainId, (typeof users)[number]['prefs']>();
  for (const u of users) {
    if (!byChain.has(u.prefs.chainId)) byChain.set(u.prefs.chainId, u.prefs);
  }

  for (const [chainId, prefs] of byChain) {
    const threshold = prefs.autoFlipFillPercent / 100;
    let open: Awaited<ReturnType<typeof listPositionsFast>>;
    try {
      open = await listPositionsFast(chainId);
    } catch (e) {
      console.warn('[autoflip] list', e instanceof Error ? e.message : e);
      continue;
    }

    for (const ladder of listOpenBidLadders(chainId)) {
      const key = `${chainId}:${ladder.ladderId}`;
      if (flipping.has(key) || closing.has(key)) continue;

      const wanted = new Set(ladder.rungs.map((r) => r.tokenId));
      const members = open.filter((p) => wanted.has(p.tokenId.toString()));
      if (members.length === 0) continue;
      if (members.some((m) => m.protocol !== 'v4')) continue;

      const fill = computeLadderFill(
        chainId,
        members,
        members.map((m) => m.tokenId.toString()),
      );
      // `>=` on a clamped fraction: a 100% threshold means a fully converted bid, and
      // dust left in the last rung must not keep it armed forever.
      if (!fill || fill.baseAcquired <= 0n || fill.filled + 1e-9 < threshold) continue;

      flipping.add(key);
      console.log(
        `[autoflip] ${key} filled ${(fill.filled * 100).toFixed(1)}% >= ${prefs.autoFlipFillPercent}% — flipping`,
      );
      try {
        const res = await executeFlipLadder({
          chainId,
          tokenId: BigInt(ladder.rungs[0].tokenId),
          protocol: 'v4',
          dex: ladder.rungs[0].dex,
          askWidthMode: prefs.askWidthMode,
          askWidthPercent: prefs.askWidthPercent,
          notify: async (t) => notifyAll(bot, `🤖 Auto-flip\n${t}`),
        });
        if (!res.ok) await notifyAll(bot, `🤖 Auto-flip skipped\n${res.message}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error('[autoflip] failed', key, msg);
        await notifyAll(bot, `❌ Auto-flip failed for ${key}:\n${msg.slice(0, 400)}`);
      } finally {
        flipping.delete(key);
      }
    }
  }
}

async function tick(bot: Bot): Promise<void> {
  if (running) return;
  running = true;
  try {
    // A flip whose ask mint failed left tokens sitting in the wallet with a saved cost
    // basis. Resuming is the highest-value thing this tick can do — the position is
    // undeployed and earning nothing — so it runs first, and unconditionally: the user
    // may have neither TP/SL nor auto-flip on and still be owed the second half of a
    // flip they asked for.
    try {
      await resumeAllPendingFlips((t) => notifyAll(bot, t));
    } catch (e) {
      console.error('[flip] resume pass', e);
    }

    // Auto-flip is independent of TP/SL — run it before the early return below.
    try {
      await autoFlipPass(bot);
    } catch (e) {
      console.error('[autoflip] pass', e);
    }

    const watchers = listPrefsWithTpSlEnabled();
    if (!watchers.length) {
      // Global off for everyone — clear pending
      pending.clear();
      return;
    }

    const enrolled = listTpSlEnrolledPositions();
    if (!enrolled.length) return;

    // Collapse ladders into single units, then group by chain
    const byChain = new Map<number, Unit[]>();
    for (const u of unitsFor(enrolled)) {
      const arr = byChain.get(u.chainId) ?? [];
      arr.push(u);
      byChain.set(u.chainId, arr);
    }

    for (const [chainIdNum, units] of byChain) {
      if (!isSupportedChainId(chainIdNum)) continue;
      const chainId = chainIdNum as SupportedChainId;

      for (const u of units) {
        const p = u.head;
        const key = u.key;
        if (closing.has(key)) continue;

        const { tp, sl } = resolveLevels(p);
        const m = await measureUnit(u);
        if (!m) {
          // Position gone — unenroll every rung
          for (const id of u.tokenIds) setPositionTpSl(chainId, id, { enabled: false });
          pending.delete(key);
          continue;
        }

        const hit = classify(m.pnlPct, tp, sl);
        const pend = pending.get(key);

        if (!hit) {
          if (pend) {
            console.log(`[tpsl] cleared pending ${key} (pnl=${m.pnlPct?.toFixed(2)}%)`);
            pending.delete(key);
            await notifyAll(
              bot,
              `↩️ TP/SL cancelled for ${m.label}\n` +
                `PnL back to ${m.pnlPct != null ? `${m.pnlPct >= 0 ? '+' : ''}${m.pnlPct.toFixed(2)}%` : 'n/a'} ` +
                `(need TP +${tp}% / SL -${sl}%)`,
            );
          }
          continue;
        }

        // First hit → arm
        if (!pend || pend.kind !== hit) {
          pending.set(key, {
            key,
            kind: hit,
            pnlPct: m.pnlPct ?? 0,
            at: Date.now(),
          });
          console.log(
            `[tpsl] arm ${hit} ${key} pnl=${m.pnlPct?.toFixed(2)}% — recheck in ${CONFIRM_MS}ms`,
          );
          await notifyAll(
            bot,
            `⚠️ TP/SL trigger (${hit.toUpperCase()}) — rechecking in 5s\n` +
              `${m.label} [${p.protocol}] · ${CHAINS[chainId].name}\n` +
              `PnL ${m.pnlPct != null ? `${m.pnlPct >= 0 ? '+' : ''}${m.pnlPct.toFixed(2)}%` : 'n/a'} ` +
              `(${formatUsd(m.pnlUsd)})\n` +
              `Levels: TP +${tp}% · SL -${sl}%\n` +
              `_Experimental: closes only if still beyond level after 5s_`,
          );

          // Dedicated recheck after 5s (don't wait for next 30s tick)
          setTimeout(() => {
            void recheckAndMaybeClose(bot, u, hit, tp, sl);
          }, CONFIRM_MS);
          continue;
        }

        // Already pending same kind — recheck handled by setTimeout
      }
    }
  } catch (e) {
    console.error('[tpsl] tick', e);
  } finally {
    running = false;
  }
}

async function recheckAndMaybeClose(
  bot: Bot,
  u: Unit,
  expected: TriggerKind,
  tp: number,
  sl: number,
): Promise<void> {
  const key = u.key;
  const pend = pending.get(key);
  if (!pend || pend.kind !== expected) return;
  if (closing.has(key)) return;

  // Re-read enrollment — any rung still enrolled keeps the unit alive
  const enrolled = listTpSlEnrolledPositions();
  const still = enrolled.some(
    (x) => x.chainId === u.chainId && u.tokenIds.includes(x.tokenId),
  );
  if (!still) {
    pending.delete(key);
    return;
  }
  if (!listPrefsWithTpSlEnabled().length) {
    pending.delete(key);
    return;
  }

  const chainId = u.chainId as SupportedChainId;
  const m = await measureUnit(u);
  if (!m) {
    pending.delete(key);
    for (const id of u.tokenIds) setPositionTpSl(chainId, id, { enabled: false });
    return;
  }

  const hit = classify(m.pnlPct, tp, sl);
  if (hit !== expected) {
    pending.delete(key);
    console.log(
      `[tpsl] recheck failed ${key}: now ${m.pnlPct?.toFixed(2)}% (wanted ${expected})`,
    );
    await notifyAll(
      bot,
      `↩️ TP/SL not confirmed for ${m.label}\n` +
        `After 5s PnL is ${m.pnlPct != null ? `${m.pnlPct >= 0 ? '+' : ''}${m.pnlPct.toFixed(2)}%` : 'n/a'} — still watching`,
    );
    return;
  }

  // Persist → close
  await executeClose(bot, u, expected, m.pnlPct ?? 0, m.pnlUsd, m.label);
}

export function startTpslWatcher(bot: Bot): void {
  if (timer) return;
  console.log(
    `[tpsl] experimental watcher started (poll ${POLL_MS / 1000}s, confirm ${CONFIRM_MS / 1000}s)`,
  );
  // First tick delayed so bot is fully up
  setTimeout(() => void tick(bot), 8_000);
  timer = setInterval(() => void tick(bot), POLL_MS);
}

export function stopTpslWatcher(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  pending.clear();
  closing.clear();
}
