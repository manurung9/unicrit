# Bridge/Swap: Across + Relay best-quote aggregation

## Goal
Integrate Across Swap API alongside Relay. Race both providers and execute the better expected output.

## Plan
- [x] `src/chain/across.ts` — GET /swap/approval, execute approvalTxns + swapTx, poll /deposit/status
- [x] `src/chain/aggregate.ts` — parallel quotes, pick max amountOut, unified format/execute
- [x] Bot `/bridge` + listed `/swap` use aggregator (re-quote on confirm)
- [x] Session types → AggregatedPreview
- [x] Revoke known Across spender; env example + README
- [x] `npm run typecheck` clean
- [x] Live quote race: BSC USDT→RH USDG (Relay vs Across both return quotes)

## Notes
- Across currently quotes **BSC → Robinhood** well; **Robinhood → BSC** often returns "No bridge routes" (falls back to Relay).
- Same-chain swaps usually Relay-only (Across is crosschain-first).
- Credentials: `ACROSS_API_KEY` + `ACROSS_INTEGRATOR_ID` in `.env` (never commit).

## Review
- Smoke: 1 USDT BSC→USDG RH → Relay ~0.950631, Across ~0.947273 → winner Relay.
- Typecheck clean.
