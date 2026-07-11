import { Bot, InlineKeyboard, type Context } from 'grammy';
import {
  CHAINS,
  RANGE_PRESETS,
  assertAddress,
  config,
  depositAssets,
  isSupportedChainId,
  txUrl,
  type RangePreset,
  type SupportedChainId,
} from '../config.js';
import { requireAuth } from './auth.js';
import { getSession, resetFlow, syncSessionFromPrefs } from './session.js';
import { getHotWalletAddress } from '../chain/clients.js';
import { listPoolsForToken } from '../chain/pools.js';
import { describeMintPreview, mintSingleSided } from '../chain/mint.js';
import { formatPositionLine, listPositions } from '../chain/positions.js';
import { closePosition } from '../chain/close.js';
import { formatCompactRange, uniswapPositionUrl } from '../chain/prices.js';
import {
  formatUnits,
  getTokenBalance,
  getTokenMeta,
  parsePercentOfBalance,
  humanToFloat,
} from '../chain/tokens.js';
import { getEffectiveDepositBalance, getNativeBalance } from '../chain/wrap.js';
import { formatUsd, getTokenPriceUsd, valueUsd } from '../price/dexscreener.js';
import {
  markClosed,
  recordLedger,
  recordOpenPosition,
  setUserPrefs,
  getUserPrefs,
  setPositionLabel,
} from '../db/index.js';
import { computePositionPnl, portfolioSummary } from '../pnl/compute.js';
import { buildQuickMintConfirm } from './quickMint.js';
import type { Address } from 'viem';

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout ${label} (${ms}ms)`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const HELP = `Uniswap v3 LP Bot

Quick mint (default)
1. Set once: /settings (chain · range width · amount %)
2. Paste token CA → Confirm → done
   (auto: top TVL pool · WETH/stable · saved width & %)

Commands
/settings — chain, range width, amount % (persistent)
/chain — set chain only
/wallet — balances
/list — positions + Close buttons
/close — close position menu
/tokens — non-ETH/WETH/USDG balances · swap → ETH
/pnl — portfolio PnL
/add — full wizard (pick pool/asset)
/cancel — reset flow
/help

Defaults persist across sessions.`;

export function createBot(): Bot {
  const bot = new Bot(config.telegramToken.trim());

  // Log every update so we can see if polling works
  bot.use(async (ctx, next) => {
    const from = ctx.from?.id;
    const text = ctx.message && 'text' in ctx.message ? ctx.message.text : undefined;
    const data = ctx.callbackQuery?.data;
    console.log(`[update] from=${from} text=${text ?? ''} cb=${data ?? ''}`);
    const t0 = Date.now();
    try {
      await next();
      console.log(`[done] from=${from} ${Date.now() - t0}ms`);
    } catch (err) {
      console.error('[handler error]', err);
      try {
        await ctx.reply(`Error: ${err instanceof Error ? err.message : String(err)}`);
      } catch {
        /* ignore */
      }
    }
  });

  bot.use(async (ctx, next) => {
    // Ignore non-private chats
    if (ctx.chat && ctx.chat.type !== 'private') {
      return;
    }
    await next();
  });

  bot.command('start', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.reply(HELP);
    await replySettings(ctx);
  });

  bot.command('help', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.reply(HELP);
  });

  bot.command('cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    resetFlow(ctx.from!.id);
    await ctx.reply('Flow cancelled.');
  });

  bot.command('settings', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await replySettings(ctx);
  });

  bot.command('chain', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await replySettings(ctx); // full inline menu includes chain
  });

  bot.callbackQuery(/^set:chain:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const id = Number(ctx.match![1]);
    if (!isSupportedChainId(id)) {
      await ctx.answerCallbackQuery({ text: 'Unsupported' });
      return;
    }
    setUserPrefs(ctx.from!.id, { chainId: id });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: `${CHAINS[id].name} ✓` });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:width:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const w = Number(ctx.match![1]) as RangePreset;
    if (!RANGE_PRESETS.includes(w)) {
      await ctx.answerCallbackQuery({ text: 'Invalid' });
      return;
    }
    setUserPrefs(ctx.from!.id, { widthPercent: w });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: `Width ${w}% ✓` });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:amt:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const pct = Number(ctx.match![1]);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
      await ctx.answerCallbackQuery({ text: 'Invalid' });
      return;
    }
    setUserPrefs(ctx.from!.id, { balancePercent: pct });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: `Amount ${pct}% ✓` });
    await replySettings(ctx, true);
  });

  bot.callbackQuery(/^set:dep:(auto|wrapped|stable)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const mode = ctx.match![1] as 'auto' | 'wrapped' | 'stable';
    setUserPrefs(ctx.from!.id, { depositMode: mode });
    syncSessionFromPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: `Deposit ${mode} ✓` });
    await replySettings(ctx, true);
  });

  bot.callbackQuery('set:done', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const p = getUserPrefs(ctx.from!.id);
    await ctx.answerCallbackQuery({ text: 'Saved' });
    try {
      await ctx.editMessageText(
        `Settings saved.\n` +
          `${CHAINS[p.chainId].name} · width ${p.widthPercent}% · amount ${p.balancePercent}% · deposit ${p.depositMode}\n\n` +
          `Paste a token CA to quick-mint.`,
      );
    } catch {
      await ctx.reply('Settings saved. Paste a CA to mint.');
    }
  });

  bot.callbackQuery('set:refresh', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery();
    await replySettings(ctx, true);
  });

  bot.command('wallet', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const chains: SupportedChainId[] = s.chainId ? [s.chainId] : [4663, 56];
    const addr = getHotWalletAddress();
    await ctx.reply(`Hot wallet:\n${addr}\n\nFetching balances…`);

    const lines: string[] = [`Hot wallet: ${addr}`];

    for (const chainId of chains) {
      lines.push(`\n${CHAINS[chainId].name} (${chainId})`);
      try {
        const native = await withTimeout(getNativeBalance(chainId), 12_000, 'native');
        lines.push(
          `  ${CHAINS[chainId].nativeSymbol} (native): ${formatUnits(native, 18)}`,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'error';
        lines.push(`  ${CHAINS[chainId].nativeSymbol} (native): ${msg}`);
      }
      for (const asset of depositAssets(chainId)) {
        try {
          const bal = await withTimeout(getTokenBalance(chainId, asset.address), 12_000, asset.symbol);
          const meta = await withTimeout(getTokenMeta(chainId, asset.address), 12_000, `${asset.symbol} meta`);
          const human = humanToFloat(bal, meta.decimals);
          let usdStr = '';
          try {
            const usd = await withTimeout(valueUsd(chainId, asset.address, human), 8_000, 'price');
            usdStr = ` (~${formatUsd(usd)})`;
          } catch {
            /* price optional */
          }
          lines.push(`  ${asset.symbol}: ${formatUnits(bal, meta.decimals)}${usdStr}`);
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'error';
          lines.push(`  ${asset.symbol}: ${msg}`);
        }
      }
    }
    await ctx.reply(lines.join('\n'));
  });

  bot.command('add', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    resetFlow(ctx.from!.id);
    const sess = getSession(ctx.from!.id);
    sess.step = 'await_ca';
    await ctx.reply(
      `Full wizard on ${CHAINS[s.chainId].name}.\n` +
        `Or just paste a CA for quick mint (uses /settings: width ${s.widthPercent}% · amount ${s.balancePercent}%).`,
    );
  });

  bot.command('list', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await handleList(ctx);
  });

  bot.command('tokens', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await handleTokens(ctx);
  });

  bot.command('pnl', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await handlePnl(ctx);
  });

  bot.command('close', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await handleCloseMenu(ctx);
  });

  // Pool pick
  bot.callbackQuery(/^pool:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const idx = Number(ctx.match![1]);
    if (!s.pools?.[idx] || !s.chainId) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }
    s.selectedPool = s.pools[idx];
    s.step = 'pick_width';
    const kb = new InlineKeyboard();
    for (const w of RANGE_PRESETS) {
      kb.text(`${w}%`, `width:${w}`).row();
    }
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      `Pool: \`${s.selectedPool.poolAddress}\`\n${s.selectedPool.label}\n\nSelect range width (from 1 tick off market):`,
      { reply_markup: kb, parse_mode: 'Markdown' },
    );
  });

  bot.callbackQuery(/^width:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    const w = Number(ctx.match![1]) as RangePreset;
    if (!RANGE_PRESETS.includes(w) || !s.chainId || !s.selectedPool) {
      await ctx.answerCallbackQuery({ text: 'Invalid' });
      return;
    }
    s.widthPercent = w;
    setUserPrefs(ctx.from!.id, { widthPercent: w });
    s.step = 'pick_asset';
    const assets = depositAssets(s.chainId);
    const kb = new InlineKeyboard();
    for (const a of assets) {
      kb.text(a.symbol, `asset:${a.address}`).row();
    }
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(
      `Width ${w}% (saved).\nPick deposit asset (single-sided):`,
      { reply_markup: kb },
    );
  });

  bot.callbackQuery(/^asset:(0x[a-fA-F0-9]{40})$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.chainId || !s.selectedPool || !s.widthPercent) {
      await ctx.answerCallbackQuery({ text: 'Session expired' });
      return;
    }
    const token = ctx.match![1] as Address;
    const pool = s.selectedPool;
    const inPool =
      pool.token0.toLowerCase() === token.toLowerCase() ||
      pool.token1.toLowerCase() === token.toLowerCase();
    if (!inPool) {
      await ctx.answerCallbackQuery({
        text: 'Asset not in this pool — pick another',
        show_alert: true,
      });
      return;
    }
    s.depositToken = token;
    const meta = await getTokenMeta(s.chainId, token);
    s.depositSymbol = meta.symbol;
    s.step = 'await_percent';
    const eff = await getEffectiveDepositBalance(s.chainId, token);
    await ctx.answerCallbackQuery();

    let balLine = `Balance: \`${formatUnits(eff.erc20, meta.decimals)} ${meta.symbol}\``;
    if (eff.isWrapped) {
      const nativeSym = CHAINS[s.chainId].nativeSymbol;
      balLine +=
        `\nNative ${nativeSym}: \`${formatUnits(eff.native, 18)}\` (wrappable \`${formatUnits(eff.wrappable, 18)}\` after gas reserve)` +
        `\n*Available for %*: \`${formatUnits(eff.effective, 18)} ${meta.symbol}\` (WETH/WBNB + wrappable native)` +
        `\n_Shortfall is auto-wrapped on mint._`;
    }

    await ctx.editMessageText(
      `Deposit *${meta.symbol}*\n${balLine}\n\n` +
        `Send % of available to use (1–100), e.g. \`25\` or \`12.5\``,
      { parse_mode: 'Markdown' },
    );
  });

  bot.callbackQuery('mint:confirm', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = getSession(ctx.from!.id);
    if (!s.selectedPool || !s.depositToken) {
      await ctx.answerCallbackQuery({ text: 'Session expired — paste CA again' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Minting…' });
    await ctx.editMessageText(
      '⏳ Minting position…\n_(auto-wraps native→WETH/WBNB if needed)_',
      { parse_mode: 'Markdown' },
    );
    try {
      const result = await mintSingleSided({
        chainId: s.chainId,
        poolAddress: s.selectedPool.poolAddress,
        depositToken: s.depositToken,
        balancePercent: s.balancePercent,
        widthPercent: s.widthPercent,
      });

      const depMeta = await getTokenMeta(s.chainId, s.depositToken);
      const depHuman = humanToFloat(result.depositAmount, depMeta.decimals);
      const depUsd =
        (await getTokenPriceUsd(s.chainId, s.depositToken) ?? 0) * depHuman;

      recordOpenPosition({
        chainId: s.chainId,
        tokenId: result.tokenId.toString(),
        poolAddress: result.poolAddress,
        token0: result.token0,
        token1: result.token1,
        fee: result.fee,
        tickLower: result.tickLower,
        tickUpper: result.tickUpper,
      });
      recordLedger({
        chainId: s.chainId,
        tokenId: result.tokenId.toString(),
        kind: 'deposit',
        tokenAddress: s.depositToken,
        amountRaw: result.depositAmount.toString(),
        amountHuman: depHuman,
        usd: depUsd,
        txHash: result.hash,
      });

      resetFlow(ctx.from!.id);
      getSession(ctx.from!.id).chainId = s.chainId;

      const wrapLine = result.wrap
        ? `Wrapped ${formatUnits(result.wrap.amount, 18)} native → ${depMeta.symbol}\n` +
          `wrap: ${txUrl(s.chainId, result.wrap.hash)}\n`
        : '';

      const meta0 = await getTokenMeta(s.chainId, result.token0);
      const meta1 = await getTokenMeta(s.chainId, result.token1);
      const name =
        !['WETH', 'WBNB', 'USDC', 'USDG'].includes(meta0.symbol.toUpperCase())
          ? meta0.symbol
          : !['WETH', 'WBNB', 'USDC', 'USDG'].includes(meta1.symbol.toUpperCase())
            ? meta1.symbol
            : `${meta0.symbol}/${meta1.symbol}`;
      setPositionLabel(s.chainId, result.tokenId.toString(), name);

      const compact = formatCompactRange({
        chainId: s.chainId,
        token0: result.token0,
        token1: result.token1,
        decimals0: meta0.decimals,
        decimals1: meta1.decimals,
        symbol0: meta0.symbol,
        symbol1: meta1.symbol,
        tickLower: result.tickLower,
        tickUpper: result.tickUpper,
        currentTick: result.currentTick,
      });
      const uniLink = uniswapPositionUrl(s.chainId, result.tokenId);

      await ctx.reply(
        `✅ ${name} #${result.tokenId}\n` +
          wrapLine +
          `Range: ${compact}\n` +
          `Deposited ~${formatUnits(result.depositAmount, depMeta.decimals)} ${depMeta.symbol} (${formatUsd(depUsd)})\n` +
          `mint: ${result.txLink}\n` +
          `${uniLink}`,
        { link_preview_options: { is_disabled: true } },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[mint failed]', msg);
      if (e instanceof Error && e.stack) console.error(e.stack);
      await ctx.reply(`Mint failed:\n${msg.slice(0, 500)}`);
    }
  });

  bot.callbackQuery('mint:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const chainId = getSession(ctx.from!.id).chainId;
    resetFlow(ctx.from!.id);
    if (chainId) getSession(ctx.from!.id).chainId = chainId;
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    await ctx.editMessageText('Mint cancelled.');
  });

  bot.callbackQuery(/^close:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const tokenId = BigInt(ctx.match![1]);
    await ctx.answerCallbackQuery({ text: 'Closing…' });
    try {
      await ctx.editMessageText(`⏳ Closing #${tokenId}…`);
    } catch {
      await ctx.reply(`⏳ Closing #${tokenId}…`);
    }
    try {
      const result = await closePosition(s.chainId, tokenId);
      recordLedger({
        chainId: s.chainId,
        tokenId: tokenId.toString(),
        kind: 'withdrawal',
        usd: result.withdrawalUsd - result.feesPortionUsd,
        amountHuman: result.amount0Human + result.amount1Human,
        txHash: result.hash,
      });
      if (result.feesPortionUsd > 0) {
        recordLedger({
          chainId: s.chainId,
          tokenId: tokenId.toString(),
          kind: 'fee_claim',
          usd: result.feesPortionUsd,
          txHash: result.hash,
        });
      }
      markClosed(s.chainId, tokenId.toString());
      resetFlow(ctx.from!.id);
      syncSessionFromPrefs(ctx.from!.id);

      await ctx.reply(
        `✅ Closed #${tokenId}\n` +
          `Received ~${result.amount0Human.toFixed(6)} ${result.symbol0} + ${result.amount1Human.toFixed(6)} ${result.symbol1}\n` +
          `Withdrawal value ~${formatUsd(result.withdrawalUsd)}\n` +
          `tx: ${result.txLink}`,
        { link_preview_options: { is_disabled: true } },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.reply(`Close failed:\n${msg.slice(0, 500)}`);
    }
  });

  // /tokens → swap to native
  bot.callbackQuery(/^swap:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const idx = Number(ctx.match![1]);
    const tok = s.walletTokens?.[idx];
    if (!tok) {
      await ctx.answerCallbackQuery({ text: 'Stale list — /tokens again' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Building swap…' });
    try {
      const { previewSwapToNative, formatSwapPreview } = await import('../chain/swap.js');
      const preview = await previewSwapToNative(s.chainId, tok.address);
      const kb = new InlineKeyboard()
        .text(`✅ Swap all ${preview.symbol} → ${CHAINS[s.chainId].nativeSymbol}`, `swapgo:${idx}`)
        .row()
        .text('❌ Cancel', 'swap:cancel');
      await ctx.reply(formatSwapPreview(preview, s.chainId), { reply_markup: kb });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await ctx.reply(`Swap preview failed:\n${msg.slice(0, 400)}`);
    }
  });

  bot.callbackQuery(/^swapgo:(\d+)$/, async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const s = syncSessionFromPrefs(ctx.from!.id);
    const idx = Number(ctx.match![1]);
    const tok = s.walletTokens?.[idx];
    if (!tok) {
      await ctx.answerCallbackQuery({ text: 'Stale — /tokens again' });
      return;
    }
    await ctx.answerCallbackQuery({ text: 'Swapping…' });
    try {
      await ctx.editMessageText(`⏳ Swapping ${tok.symbol} → ${CHAINS[s.chainId].nativeSymbol}…`);
    } catch {
      /* ignore */
    }
    try {
      const { swapTokenToNative } = await import('../chain/swap.js');
      const result = await swapTokenToNative(s.chainId, tok.address);
      await ctx.reply(
        `✅ Swapped ${result.symbol} → ${CHAINS[s.chainId].nativeSymbol}\n` +
          `tx: ${result.txLink}`,
        { link_preview_options: { is_disabled: true } },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[swap failed]', msg);
      await ctx.reply(`Swap failed:\n${msg.slice(0, 500)}`);
    }
  });

  bot.callbackQuery('swap:cancel', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    await ctx.answerCallbackQuery({ text: 'Cancelled' });
    try {
      await ctx.editMessageText('Swap cancelled.');
    } catch {
      /* ignore */
    }
  });

  // Text / CA / percent
  bot.on('message:text', async (ctx) => {
    if (!(await requireAuth(ctx))) return;
    const text = ctx.message.text.trim();
    if (text.startsWith('/')) return;

    const s = syncSessionFromPrefs(ctx.from!.id);

    // CA paste → quick mint (defaults) unless in full wizard await_ca with explicit multi-pick
    if (s.step === 'await_ca' || /^0x[a-fA-F0-9]{40}$/i.test(text)) {
      let ca: Address;
      try {
        ca = assertAddress(text);
      } catch {
        if (s.step === 'await_ca') await ctx.reply('Send a valid 0x contract address.');
        return;
      }

      // /add sets step await_ca → full pool picker; otherwise quick mint
      if (s.step === 'await_ca') {
        await ctx.reply('Fetching Uniswap v3 pools (TVL)…');
        try {
          const pools = await listPoolsForToken(s.chainId, ca);
          if (!pools.length) {
            await ctx.reply('No Uniswap v3 pools found for this token on the selected chain.');
            return;
          }
          s.tokenCa = ca;
          s.pools = pools.slice(0, 20);
          s.step = 'pick_pool';
          const kb = new InlineKeyboard();
          s.pools.forEach((p, i) => {
            const tvl =
              p.tvlUsd >= 1000 ? `$${(p.tvlUsd / 1000).toFixed(1)}k` : `$${p.tvlUsd.toFixed(0)}`;
            kb.text(
              `${i + 1}. ${p.otherSymbol} ${((p.fee ?? 0) / 10000).toFixed(2)}% TVL ${tvl}`,
              `pool:${i}`,
            ).row();
          });
          await ctx.reply(
            `Found ${s.pools.length} pool(s) on ${CHAINS[s.chainId].name}. Pick one (or next time just paste CA for quick mint):`,
            { reply_markup: kb },
          );
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          await ctx.reply(`Failed to list pools: ${msg}`);
        }
        return;
      }

      // Quick mint
      await ctx.reply(
        `Quick mint on ${CHAINS[s.chainId].name} · width ${s.widthPercent}% · amount ${s.balancePercent}%…`,
      );
      try {
        const q = await buildQuickMintConfirm(s, ca);
        s.tokenCa = ca;
        s.selectedPool = q.pool;
        s.pools = [q.pool];
        s.depositToken = q.depositToken;
        s.depositSymbol = q.depositSymbol;
        s.step = 'confirm_mint';
        const kb = new InlineKeyboard()
          .text('✅ Confirm mint', 'mint:confirm')
          .text('❌ Cancel', 'mint:cancel');
        await ctx.reply(q.text, { reply_markup: kb });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Quick mint failed: ${msg}`);
      }
      return;
    }

    // Percent input (wizard or settings override)
    if (s.step === 'await_percent') {
      const pct = Number(text.replace('%', ''));
      if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
        await ctx.reply('Enter a number from 1 to 100 (e.g. 25).');
        return;
      }
      if (!s.depositToken || !s.selectedPool) {
        await ctx.reply('Session expired. Paste CA again.');
        return;
      }
      s.balancePercent = pct;
      setUserPrefs(ctx.from!.id, { balancePercent: pct });
      s.step = 'confirm_mint';
      try {
        const preview = await describeMintPreview({
          chainId: s.chainId,
          poolAddress: s.selectedPool.poolAddress,
          depositToken: s.depositToken,
          balancePercent: pct,
          widthPercent: s.widthPercent,
        });
        const eff = await getEffectiveDepositBalance(s.chainId, s.depositToken);
        const meta = await getTokenMeta(s.chainId, s.depositToken);
        const amt = parsePercentOfBalance(eff.effective, pct);
        const kb = new InlineKeyboard()
          .text('✅ Confirm mint', 'mint:confirm')
          .text('❌ Cancel', 'mint:cancel');
        await ctx.reply(`Confirm mint\n\n${preview}`, { reply_markup: kb });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await ctx.reply(`Preview failed: ${msg}`);
      }
    }
  });

  bot.catch((err) => {
    console.error('Bot error', err.error ?? err);
    console.error(err);
  });

  return bot;
}

function mark(on: boolean, label: string): string {
  return on ? `✓ ${label}` : label;
}

async function replySettings(ctx: Context, edit = false): Promise<void> {
  const prefs = getUserPrefs(ctx.from!.id);
  syncSessionFromPrefs(ctx.from!.id);

  const depLabel =
    prefs.depositMode === 'wrapped'
      ? CHAINS[prefs.chainId].wrappedSymbol
      : prefs.depositMode === 'stable'
        ? prefs.chainId === 4663
          ? 'USDG/USDC'
          : 'USDC'
        : 'Auto';

  const text =
    `⚙️ Settings (all inline · saved)\n\n` +
    `Chain: ${CHAINS[prefs.chainId].name} (${prefs.chainId})\n` +
    `Range width: ${prefs.widthPercent}%\n` +
    `Amount: ${prefs.balancePercent}% of balance\n` +
    `Deposit: ${depLabel}\n\n` +
    `Tap to change · then paste a CA to mint.`;

  const kb = new InlineKeyboard()
    // Chain
    .text(mark(prefs.chainId === 4663, 'Robinhood'), 'set:chain:4663')
    .text(mark(prefs.chainId === 56, 'BSC'), 'set:chain:56')
    .row()
    // Range width
    .text(mark(prefs.widthPercent === 20, 'Width 20%'), 'set:width:20')
    .text(mark(prefs.widthPercent === 30, 'Width 30%'), 'set:width:30')
    .text(mark(prefs.widthPercent === 50, 'Width 50%'), 'set:width:50')
    .row()
    // Amount %
    .text(mark(prefs.balancePercent === 10, 'Amt 10%'), 'set:amt:10')
    .text(mark(prefs.balancePercent === 25, 'Amt 25%'), 'set:amt:25')
    .text(mark(prefs.balancePercent === 50, 'Amt 50%'), 'set:amt:50')
    .text(mark(prefs.balancePercent === 100, 'Amt 100%'), 'set:amt:100')
    .row()
    // Deposit mode
    .text(mark(prefs.depositMode === 'auto', 'Dep Auto'), 'set:dep:auto')
    .text(
      mark(prefs.depositMode === 'wrapped', CHAINS[prefs.chainId].wrappedSymbol),
      'set:dep:wrapped',
    )
    .text(mark(prefs.depositMode === 'stable', 'Stable'), 'set:dep:stable')
    .row()
    .text('🔄 Refresh', 'set:refresh')
    .text('✅ Done', 'set:done');

  if (edit && ctx.callbackQuery) {
    try {
      await ctx.editMessageText(text, { reply_markup: kb });
      return;
    } catch {
      /* fall through if message unchanged */
    }
  }
  await ctx.reply(text, { reply_markup: kb });
}

async function handleList(ctx: Context): Promise<void> {
  const s = syncSessionFromPrefs(ctx.from!.id);
  await ctx.reply(`Loading positions on ${CHAINS[s.chainId].name}…`);
  try {
    const positions = await listPositions(s.chainId);
    if (!positions.length) {
      await ctx.reply('No open NPM positions for the hot wallet on this chain.');
      return;
    }
    const chunks: string[] = [];
    for (const p of positions) {
      chunks.push(await formatPositionLine(p));
    }
    let live = 0;
    let unclaimed = 0;
    for (const p of positions) {
      live += p.valueUsd;
      unclaimed += p.unclaimedFeesUsd;
    }
    const header = await portfolioSummary(s.chainId, live, unclaimed);
    let msg = header + '\n\n' + chunks.join('\n\n');
    if (msg.length > 3500) msg = msg.slice(0, 3490) + '\n…';

    // Close buttons (up to 8 per keyboard row limit comfort)
    const kb = new InlineKeyboard();
    for (const p of positions.slice(0, 20)) {
      const name =
        !['WETH', 'WBNB', 'USDC', 'USDG'].includes(p.symbol0.toUpperCase())
          ? p.symbol0
          : !['WETH', 'WBNB', 'USDC', 'USDG'].includes(p.symbol1.toUpperCase())
            ? p.symbol1
            : `#${p.tokenId}`;
      kb.text(`🗑 Close ${name} #${p.tokenId}`, `close:${p.tokenId}`).row();
    }

    await ctx.reply(msg, {
      reply_markup: kb,
      link_preview_options: { is_disabled: true },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await ctx.reply(`List failed: ${msg}`);
  }
}

async function handleTokens(ctx: Context): Promise<void> {
  const s = syncSessionFromPrefs(ctx.from!.id);
  await ctx.reply(
    `Scanning non-${CHAINS[s.chainId].nativeSymbol}/WETH/USDG tokens on ${CHAINS[s.chainId].name}…`,
  );
  try {
    const { listNonCoreTokens, formatTokenLine } = await import('../chain/tokenBalances.js');
    const tokens = await listNonCoreTokens(s.chainId);
    if (!tokens.length) {
      await ctx.reply(
        `No extra ERC-20 balances found (or RPC can't enumerate tokens).\n` +
          `Alchemy RPC is required for discovery. Core: ETH/WETH/USDG/USDC hidden.`,
      );
      return;
    }
    s.walletTokens = tokens.map((t) => ({ address: t.address, symbol: t.symbol }));
    const lines = tokens.map((t, i) => formatTokenLine(t, i));
    let msg = `Tokens (${CHAINS[s.chainId].name}) — tap Swap → ${CHAINS[s.chainId].nativeSymbol}\n\n` + lines.join('\n\n');
    if (msg.length > 3500) msg = msg.slice(0, 3490) + '\n…';

    const kb = new InlineKeyboard();
    for (let i = 0; i < Math.min(tokens.length, 20); i++) {
      const t = tokens[i]!;
      kb.text(`🔄 Swap ${t.symbol}`, `swap:${i}`).row();
    }
    await ctx.reply(msg, { reply_markup: kb, link_preview_options: { is_disabled: true } });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await ctx.reply(`Tokens failed: ${msg}`);
  }
}

async function handlePnl(ctx: Context): Promise<void> {
  const s = syncSessionFromPrefs(ctx.from!.id);
  try {
    let live = 0;
    let unclaimed = 0;
    const positions = await listPositions(s.chainId);
    // format once to correct valueUsd via price fix path
    for (const p of positions) {
      await formatPositionLine(p);
      live += p.valueUsd;
      unclaimed += p.unclaimedFeesUsd;
    }
    await ctx.reply(await portfolioSummary(s.chainId, live, unclaimed));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await ctx.reply(`PnL failed: ${msg}`);
  }
}

async function handleCloseMenu(ctx: Context): Promise<void> {
  const s = syncSessionFromPrefs(ctx.from!.id);
  try {
    const positions = await listPositions(s.chainId);
    if (!positions.length) {
      await ctx.reply('No open positions to close.');
      return;
    }
    s.step = 'pick_close';
    s.closeTokenIds = positions.map((p) => p.tokenId.toString());
    const kb = new InlineKeyboard();
    for (const p of positions.slice(0, 20)) {
      kb.text(
        `#${p.tokenId} ${p.symbol0}/${p.symbol1} $${p.valueUsd.toFixed(0)}`,
        `close:${p.tokenId}`,
      ).row();
    }
    await ctx.reply('Select position to fully close:', { reply_markup: kb });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await ctx.reply(`Close menu failed: ${msg}`);
  }
}
