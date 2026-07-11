# Security

## Never commit

| Path | Why |
|------|-----|
| `.env` | Bot token, Telegram ids, RPC keys, optional private key |
| `data/hot-wallet.json` | Hot wallet private key |
| `data/bot.json` | User prefs, ledger, Telegram user ids |

## Hot wallet

- Auto-generated on first run if `PRIVATE_KEY` is unset
- Full control of funds on that address
- Back up offline; do not paste into Telegram or Discord

## Allowlist

Only `TELEGRAM_USER_IDS` can use the bot. Empty/misconfigured allowlist will refuse startup or unauthorized users.

## Reporting

If you find a vulnerability in this repo, open a private security advisory or contact the maintainer. Do not open a public issue with live keys or funded addresses.
