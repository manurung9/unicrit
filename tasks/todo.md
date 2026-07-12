# Bridge: Robinhood ↔ BSC via Relay

## Goal
Add `/bridge` so the hot wallet can bridge between Robinhood (4663) and BSC (56) using Relay API.

## Asset matrix
| From RH | To BSC |
|---------|--------|
| USDG, ETH, WETH | USDT, BNB, WBNB |

| From BSC | To RH |
|----------|-------|
| USDT, BNB, WBNB | USDG, ETH, WETH |

Suggested same-kind pairs: USDG↔USDT, ETH↔BNB, WETH↔WBNB (cross pairs allowed).

## Plan
- [x] `src/chain/relay.ts` — quote/v2, execute transaction+signature steps, poll status/v3
- [x] Bridge asset constants + session steps
- [x] Bot: `/bridge` flow (direction → from → to → amount → quote → confirm)
- [x] Register command, `.env.example` `RELAY_API_KEY`, README
- [x] `npm run typecheck`

## Review
- Live quotes verified for USDG↔USDT, ETH↔BNB, WETH↔WBNB and cross pairs.
- Typecheck clean.
- Execution path: re-quote on confirm → approve/deposit txs → poll `/intents/status/v3`.
