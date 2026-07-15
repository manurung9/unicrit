# Multi-wallet support

## Goal
Multiple hot wallets: generate, import PK, select active, transfer between wallets.

## Plan
- [x] `src/wallet/keys.ts` — multi-wallet JSON store + migrate legacy hot-wallet.json / PRIVATE_KEY
- [x] `src/chain/clients.ts` — active-wallet dynamic account + per-wallet client cache
- [x] `src/chain/transfer.ts` — native + deposit-token transfer between wallets
- [x] Session steps for import PK / transfer amount / rename
- [x] `/wallet` UI: list, select, generate, import, transfer, reveal, delete
- [x] config/index boot logging + README + .env.example
- [x] `npm run typecheck` clean

## Review
- Active wallet drives all mint/swap/bridge/close via `getHotWalletAddress()` / `getWalletClient()`.
- Store: `data/wallets.json` (mode 0600). Legacy `hot-wallet.json` / `PRIVATE_KEY` migrated once.
- Transfer: pick from → to → chain → asset → amount → confirm.
- Import PK: best-effort delete of the key message.
