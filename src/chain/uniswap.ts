/**
 * Uniswap SDK ESM builds break under Node (directory imports).
 * Load via createRequire (CJS) for runtime compatibility.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const v3Sdk = require('@uniswap/v3-sdk') as typeof import('@uniswap/v3-sdk');
// eslint-disable-next-line @typescript-eslint/no-require-imports
export const sdkCore = require('@uniswap/sdk-core') as typeof import('@uniswap/sdk-core');

export const {
  nearestUsableTick,
  TickMath,
  Pool,
  Position,
  FeeAmount,
  TICK_SPACINGS,
  tickToPrice,
  priceToClosestTick,
} = v3Sdk;

export const { Token } = sdkCore;
