# PancakeSwap V3 on BSC

## Plan
- [x] Config + DexId + resolveV3Contracts + TICK_SPACINGS[2500]
- [x] DexScreener multi-dex + pool labels
- [x] Mint + DB dex
- [x] Positions list/get/close/claim multi-NPM
- [x] Swap + revoke
- [x] Bot UI + README
- [x] Typecheck

## Review
- PancakeSwap V3 on BSC coexists with Uniswap; pool picker auto-merges by TVL
- Full LP lifecycle: discover → mint → list → claim → close → leftover swap
- No new npm deps — ABI-compatible with Uniswap V3; `TICK_SPACINGS[2500]=50` patch for PCS medium fee
- Smoke: CAKE discovery returns both PCS + UNI pools; typecheck clean
