import { config } from './config.js';
import { getDb } from './db/index.js';
import { getHotWalletAddress } from './chain/clients.js';
import { createBot } from './bot/bot.js';

async function main() {
  getDb();
  const address = getHotWalletAddress();
  console.log('LP Uniswap bot starting…');
  console.log('Hot wallet:', address);
  console.log('Wallet source:', config.walletSource, `(${config.walletPath})`);
  console.log('Allowed users:', [...config.allowedUserIds].join(', '));
  console.log('Chains: 4663 (Robinhood), 56 (BSC)');

  const bot = createBot();

  // Ensure long-polling mode (no webhook) so getUpdates works
  try {
    await bot.api.deleteWebhook({ drop_pending_updates: false });
    console.log('Webhook cleared — using long polling');
  } catch (e) {
    console.warn('deleteWebhook failed (continuing):', e);
  }

  bot.start({
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: false,
    onStart: (info) => {
      console.log(`Bot @${info.username} online (polling)`);
    },
  });

  // Keep process alive; surface unhandled poll errors
  process.once('SIGINT', () => bot.stop());
  process.once('SIGTERM', () => bot.stop());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
