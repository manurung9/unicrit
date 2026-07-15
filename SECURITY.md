# Security

## Never commit

| Path | Why |
|------|-----|
| `.env` | Bot token, Telegram ids, RPC keys, optional private key |
| `data/wallets.json` | Multi-wallet private keys (active + imports) |
| `data/hot-wallet.json` | Legacy single hot wallet private key |
| `data/bot.json` | User prefs, ledger, Telegram user ids |

## Hot wallets

- Stored in `data/wallets.json` (multi-wallet: generate / import via `/wallet`)
- Migrates legacy `PRIVATE_KEY` or `data/hot-wallet.json` on first multi-wallet boot
- Active wallet has full control of funds for mint/swap/bridge
- Back up offline; import/reveal PK only in private chats; delete key messages after use

## Allowlist

Only `TELEGRAM_USER_IDS` can use the bot. Empty/misconfigured allowlist will refuse startup or unauthorized users.

## Reporting

If you find a vulnerability in this repo, open a private security advisory or contact the maintainer. Do not open a public issue with live keys or funded addresses.
