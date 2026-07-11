/**
 * Uniswap v4 helpers: PoolKey, pool load, mint, list, close.
 */
import {
  encodeAbiParameters,
  encodePacked,
  keccak256,
  maxUint256,
  type Address,
  type Hash,
  type Hex,
  decodeEventLog,
} from 'viem';
import {
  CHAINS,
  PERMIT2,
  type RangePreset,
  type SupportedChainId,
  txUrl,
} from '../config.js';
import {
  erc20Abi,
  permit2Abi,
  stateViewAbi,
  v4PositionManagerAbi,
} from './abis.js';
import { getHotWalletAddress, getPublicClient, getWalletClient } from './clients.js';
import {
  Token,
  Ether,
  V4Pool,
  V4Position,
  nearestUsableTick,
  TickMath,
} from './uniswap.js';
import {
  fetchUniswapV4PoolsForToken,
  type DexPair,
  getTokenPriceUsd,
  formatUsd,
} from '../price/dexscreener.js';
import { getTokenMeta, formatUnits, humanToFloat, parsePercentOfBalance } from './tokens.js';
import {
  ensureWrappedBalance,
  getEffectiveDepositBalance,
  type WrapResult,
} from './wrap.js';
import { assertOutOfRange, computeSingleSidedRange } from './ticks.js';
import {
  formatCompactRange,
  formatSubscriptPrice,
  priceAtTick,
} from './prices.js';
import type { OnChainPosition } from './positions.js';
import {
  getPositionOpenedAt,
  listTrackedTokenIds,
} from '../db/index.js';
import { computePositionPnl } from '../pnl/compute.js';
import {
  formatAge,
  formatEthVal,
  uniswapPositionUrl,
} from './prices.js';
import { config } from '../config.js';

export type V4PoolKey = {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
};

export type V4PoolInfo = {
  protocol: 'v4';
  poolId: Hex;
  poolKey: V4PoolKey;
  token0: Awaited<ReturnType<typeof getTokenMeta>>;
  token1: Awaited<ReturnType<typeof getTokenMeta>>;
  fee: number;
  tickSpacing: number;
  hooks: Address;
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  tvlUsd?: number;
  dexUrl?: string;
};

export type ListedV4Pool = {
  protocol: 'v4';
  pair: DexPair;
  /** PoolId (bytes32 hex) — used as identifier in UI/session */
  poolAddress: string;
  poolId: Hex;
  poolKey: V4PoolKey;
  fee: number;
  tvlUsd: number;
  token0: Address;
  token1: Address;
  otherSymbol: string;
  otherAddress: Address;
  label: string;
};

const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const HOOKS_ZERO = ZERO;

/** Common fee → tickSpacing for vanilla (no-hook) pools */
const FEE_SPACING: [number, number][] = [
  [100, 1],
  [500, 10],
  [3000, 60],
  [10000, 200],
];

/** Truncate full poolId (bytes32) to bytes25 for PositionManager.poolKeys */
export function poolIdToBytes25(poolId: string): Hex {
  const hex = poolId.startsWith('0x') ? poolId.slice(2) : poolId;
  if (hex.length < 50) throw new Error(`Invalid poolId: ${poolId}`);
  return `0x${hex.slice(0, 50)}` as Hex;
}

export function computePoolId(key: V4PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'address' },
        { type: 'uint24' },
        { type: 'int24' },
        { type: 'address' },
      ],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}

function sortCurrencies(a: Address, b: Address): [Address, Address] {
  return a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a];
}

/**
 * Resolve PoolKey for a DexScreener v4 pair (pairAddress = poolId).
 */
export async function resolveV4PoolKey(
  chainId: SupportedChainId,
  poolId: Hex,
  tokenA: Address,
  tokenB: Address,
): Promise<V4PoolKey | null> {
  const client = getPublicClient(chainId);
  const posm = CHAINS[chainId].v4PositionManager;

  // 1) PositionManager cache (populated after first mint via POSM)
  try {
    const key = await client.readContract({
      address: posm,
      abi: v4PositionManagerAbi,
      functionName: 'poolKeys',
      args: [poolIdToBytes25(poolId)],
    });
    const tickSpacing = Number(key[3]);
    if (tickSpacing !== 0) {
      return {
        currency0: key[0] as Address,
        currency1: key[1] as Address,
        fee: Number(key[2]),
        tickSpacing,
        hooks: key[4] as Address,
      };
    }
  } catch {
    /* empty mapping or revert */
  }

  // 2) Brute-force common fee/spacing with zero hooks; match poolId
  const [c0, c1] = sortCurrencies(tokenA, tokenB);
  for (const [fee, spacing] of FEE_SPACING) {
    const candidate: V4PoolKey = {
      currency0: c0,
      currency1: c1,
      fee,
      tickSpacing: spacing,
      hooks: HOOKS_ZERO,
    };
    const id = computePoolId(candidate);
    if (id.toLowerCase() === poolId.toLowerCase()) {
      // verify initialized
      try {
        const slot0 = await client.readContract({
          address: CHAINS[chainId].v4StateView,
          abi: stateViewAbi,
          functionName: 'getSlot0',
          args: [id],
        });
        if ((slot0[0] as bigint) > 0n) return candidate;
      } catch {
        continue;
      }
      return candidate;
    }
  }

  // 3) Try native ETH as currency0 (address zero) when one side is WETH
  const wrapped = CHAINS[chainId].wrapped.toLowerCase();
  for (const token of [tokenA, tokenB]) {
    if (token.toLowerCase() !== wrapped) continue;
    const other = token.toLowerCase() === tokenA.toLowerCase() ? tokenB : tokenA;
    const [n0, n1] = sortCurrencies(ZERO, other);
    for (const [fee, spacing] of FEE_SPACING) {
      const candidate: V4PoolKey = {
        currency0: n0,
        currency1: n1,
        fee,
        tickSpacing: spacing,
        hooks: HOOKS_ZERO,
      };
      const id = computePoolId(candidate);
      if (id.toLowerCase() === poolId.toLowerCase()) return candidate;
    }
  }

  return null;
}

export async function listV4PoolsForToken(
  chainId: SupportedChainId,
  tokenCa: Address,
): Promise<ListedV4Pool[]> {
  const pairs = await fetchUniswapV4PoolsForToken(chainId, tokenCa);
  const out: ListedV4Pool[] = [];

  for (const pair of pairs) {
    const poolId = (pair.pairAddress.startsWith('0x')
      ? pair.pairAddress
      : `0x${pair.pairAddress}`) as Hex;
    if (poolId.length !== 66) continue;

    const base = pair.baseToken.address as Address;
    const quote = pair.quoteToken.address as Address;
    const ca = tokenCa.toLowerCase();
    if (base.toLowerCase() !== ca && quote.toLowerCase() !== ca) continue;

    try {
      const poolKey = await resolveV4PoolKey(chainId, poolId, base, quote);
      if (!poolKey) continue;

      // Confirm state exists
      const client = getPublicClient(chainId);
      const slot0 = await client.readContract({
        address: CHAINS[chainId].v4StateView,
        abi: stateViewAbi,
        functionName: 'getSlot0',
        args: [poolId],
      });
      if ((slot0[0] as bigint) === 0n) continue;

      const otherIs0 = poolKey.currency0.toLowerCase() !== ca;
      // currency may be native zero — map for "other"
      let otherAddress = (otherIs0 ? poolKey.currency0 : poolKey.currency1) as Address;
      if (otherAddress.toLowerCase() === ZERO) otherAddress = CHAINS[chainId].wrapped;

      let otherSymbol =
        base.toLowerCase() === otherAddress.toLowerCase()
          ? pair.baseToken.symbol
          : quote.toLowerCase() === otherAddress.toLowerCase()
            ? pair.quoteToken.symbol
            : otherIs0
              ? pair.baseToken.symbol
              : pair.quoteToken.symbol;

      if (poolKey.currency0.toLowerCase() === ZERO || poolKey.currency1.toLowerCase() === ZERO) {
        if (otherAddress.toLowerCase() === CHAINS[chainId].wrapped.toLowerCase()) {
          otherSymbol = CHAINS[chainId].wrappedSymbol;
        }
      }

      const tvlUsd = pair.liquidity?.usd ?? 0;
      const feeLabel = `${(poolKey.fee / 10000).toFixed(2)}%`;
      out.push({
        protocol: 'v4',
        pair,
        poolAddress: poolId,
        poolId,
        poolKey,
        fee: poolKey.fee,
        tvlUsd,
        token0: poolKey.currency0,
        token1: poolKey.currency1,
        otherSymbol,
        otherAddress,
        label: `v4 · ${otherSymbol} · fee ${feeLabel} · TVL $${tvlUsd.toFixed(0)}`,
      });
    } catch (e) {
      console.warn('[v4 pool skip]', poolId.slice(0, 18), e instanceof Error ? e.message : e);
    }
  }

  const seen = new Set<string>();
  const unique = out.filter((p) => {
    const k = p.poolId.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  unique.sort((a, b) => b.tvlUsd - a.tvlUsd);
  return unique;
}

export async function loadV4Pool(
  chainId: SupportedChainId,
  poolIdOrKey: Hex | V4PoolKey,
): Promise<V4PoolInfo> {
  const client = getPublicClient(chainId);
  let poolKey: V4PoolKey;
  let poolId: Hex;

  if (typeof poolIdOrKey === 'string') {
    poolId = poolIdOrKey as Hex;
    // try poolKeys first
    try {
      const key = await client.readContract({
        address: CHAINS[chainId].v4PositionManager,
        abi: v4PositionManagerAbi,
        functionName: 'poolKeys',
        args: [poolIdToBytes25(poolId)],
      });
      if (Number(key[3]) !== 0) {
        poolKey = {
          currency0: key[0] as Address,
          currency1: key[1] as Address,
          fee: Number(key[2]),
          tickSpacing: Number(key[3]),
          hooks: key[4] as Address,
        };
      } else {
        throw new Error('empty');
      }
    } catch {
      throw new Error(
        `Cannot resolve v4 PoolKey for ${poolId}. Mint once via PositionManager or ensure pool is known.`,
      );
    }
  } else {
    poolKey = poolIdOrKey;
    poolId = computePoolId(poolKey);
  }

  const [slot0, liquidity] = await Promise.all([
    client.readContract({
      address: CHAINS[chainId].v4StateView,
      abi: stateViewAbi,
      functionName: 'getSlot0',
      args: [poolId],
    }),
    client.readContract({
      address: CHAINS[chainId].v4StateView,
      abi: stateViewAbi,
      functionName: 'getLiquidity',
      args: [poolId],
    }),
  ]);

  const addr0 =
    poolKey.currency0.toLowerCase() === ZERO
      ? CHAINS[chainId].wrapped
      : poolKey.currency0;
  const addr1 =
    poolKey.currency1.toLowerCase() === ZERO
      ? CHAINS[chainId].wrapped
      : poolKey.currency1;

  const [token0, token1] = await Promise.all([
    getTokenMeta(chainId, addr0),
    getTokenMeta(chainId, addr1),
  ]);
  // keep native symbol if currency is zero
  if (poolKey.currency0.toLowerCase() === ZERO) {
    token0.symbol = CHAINS[chainId].nativeSymbol;
    token0.address = ZERO;
  }
  if (poolKey.currency1.toLowerCase() === ZERO) {
    token1.symbol = CHAINS[chainId].nativeSymbol;
    token1.address = ZERO;
  }

  return {
    protocol: 'v4',
    poolId,
    poolKey,
    token0,
    token1,
    fee: poolKey.fee,
    tickSpacing: poolKey.tickSpacing,
    hooks: poolKey.hooks,
    sqrtPriceX96: slot0[0] as bigint,
    tick: Number(slot0[1]),
    liquidity: liquidity as bigint,
  };
}

// ── Permit2 ──────────────────────────────────────────────────────────

async function ensurePermit2Allowance(
  chainId: SupportedChainId,
  token: Address,
  amount: bigint,
): Promise<void> {
  if (token.toLowerCase() === ZERO) return;

  const client = getPublicClient(chainId);
  const wallet = getWalletClient(chainId);
  const owner = getHotWalletAddress();
  const posm = CHAINS[chainId].v4PositionManager;

  // 1) ERC20 → Permit2
  const ercAllowance = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [owner, PERMIT2],
  });
  if (ercAllowance < amount) {
    const hash = await wallet.writeContract({
      address: token,
      abi: erc20Abi,
      functionName: 'approve',
      args: [PERMIT2, maxUint256],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await client.waitForTransactionReceipt({ hash });
  }

  // 2) Permit2 → PositionManager
  const now = Math.floor(Date.now() / 1000);
  const [allowedAmt, expiration] = await client.readContract({
    address: PERMIT2,
    abi: permit2Abi,
    functionName: 'allowance',
    args: [owner, token, posm],
  });
  const need = amount > (1n << 160n) - 1n ? (1n << 160n) - 1n : amount;
  if (allowedAmt < need || Number(expiration) <= now + 60) {
    const max160 = (1n << 160n) - 1n;
    const exp = (1n << 48n) - 1n; // max uint48
    const hash = await wallet.writeContract({
      address: PERMIT2,
      abi: permit2Abi,
      functionName: 'approve',
      args: [token, posm, max160, Number(exp)],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await client.waitForTransactionReceipt({ hash });
  }
}

// ── Actions encoding ─────────────────────────────────────────────────

const Actions = {
  MINT_POSITION: 0x02,
  BURN_POSITION: 0x03,
  SETTLE_PAIR: 0x0d,
  TAKE_PAIR: 0x11,
  SWEEP: 0x14,
} as const;

function encodeMintUnlockData(params: {
  poolKey: V4PoolKey;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  amount0Max: bigint;
  amount1Max: bigint;
  recipient: Address;
  hookData?: Hex;
  useNative?: boolean;
}): Hex {
  const hookData = params.hookData ?? '0x';
  const actions = params.useNative
    ? encodePacked(
        ['uint8', 'uint8', 'uint8'],
        [Actions.MINT_POSITION, Actions.SETTLE_PAIR, Actions.SWEEP],
      )
    : encodePacked(['uint8', 'uint8'], [Actions.MINT_POSITION, Actions.SETTLE_PAIR]);

  const mintParam = encodeAbiParameters(
    [
      {
        type: 'tuple',
        components: [
          { name: 'currency0', type: 'address' },
          { name: 'currency1', type: 'address' },
          { name: 'fee', type: 'uint24' },
          { name: 'tickSpacing', type: 'int24' },
          { name: 'hooks', type: 'address' },
        ],
      },
      { type: 'int24' },
      { type: 'int24' },
      { type: 'uint256' },
      { type: 'uint128' },
      { type: 'uint128' },
      { type: 'address' },
      { type: 'bytes' },
    ],
    [
      {
        currency0: params.poolKey.currency0,
        currency1: params.poolKey.currency1,
        fee: params.poolKey.fee,
        tickSpacing: params.poolKey.tickSpacing,
        hooks: params.poolKey.hooks,
      },
      params.tickLower,
      params.tickUpper,
      params.liquidity,
      params.amount0Max,
      params.amount1Max,
      params.recipient,
      hookData,
    ],
  );

  const settleParam = encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }],
    [params.poolKey.currency0, params.poolKey.currency1],
  );

  const paramList: Hex[] = [mintParam, settleParam];
  if (params.useNative) {
    paramList.push(
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'address' }],
        [ZERO, params.recipient],
      ),
    );
  }

  return encodeAbiParameters(
    [{ type: 'bytes' }, { type: 'bytes[]' }],
    [actions, paramList],
  );
}

function encodeBurnUnlockData(params: {
  tokenId: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
  currency0: Address;
  currency1: Address;
  recipient: Address;
  hookData?: Hex;
}): Hex {
  const actions = encodePacked(
    ['uint8', 'uint8'],
    [Actions.BURN_POSITION, Actions.TAKE_PAIR],
  );
  const burnParam = encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'bytes' }],
    [params.tokenId, params.amount0Min, params.amount1Min, params.hookData ?? '0x'],
  );
  const takeParam = encodeAbiParameters(
    [{ type: 'address' }, { type: 'address' }, { type: 'address' }],
    [params.currency0, params.currency1, params.recipient],
  );
  return encodeAbiParameters(
    [{ type: 'bytes' }, { type: 'bytes[]' }],
    [actions, [burnParam, takeParam]],
  );
}

// ── Mint ─────────────────────────────────────────────────────────────

export type V4MintParams = {
  chainId: SupportedChainId;
  poolId: Hex;
  poolKey: V4PoolKey;
  depositToken: Address;
  balancePercent: number;
  widthPercent: RangePreset;
  edgeBufferPercent?: number;
};

export type V4MintResult = {
  protocol: 'v4';
  hash: Hash;
  tokenId: bigint;
  amount0: bigint;
  amount1: bigint;
  tickLower: number;
  tickUpper: number;
  currentTick: number;
  depositToken: Address;
  depositAmount: bigint;
  txLink: string;
  poolAddress: string;
  poolId: Hex;
  fee: number;
  token0: Address;
  token1: Address;
  wrap?: WrapResult;
};

function currencyIsDeposit(currency: Address, deposit: Address, wrapped: Address): boolean {
  const c = currency.toLowerCase();
  const d = deposit.toLowerCase();
  if (c === d) return true;
  // native ↔ wrapped for deposit matching
  if (c === ZERO && d === wrapped.toLowerCase()) return true;
  if (d === ZERO && c === wrapped.toLowerCase()) return true;
  return false;
}

export async function mintV4SingleSided(params: V4MintParams): Promise<V4MintResult> {
  const {
    chainId,
    poolId,
    poolKey,
    depositToken,
    balancePercent,
    widthPercent,
    edgeBufferPercent = 1,
  } = params;

  let pool = await loadV4Pool(chainId, poolKey);
  const wrapped = CHAINS[chainId].wrapped;
  const depositLower = depositToken.toLowerCase();

  const isToken0 = currencyIsDeposit(poolKey.currency0, depositToken, wrapped);
  const isToken1 = currencyIsDeposit(poolKey.currency1, depositToken, wrapped);
  if (!isToken0 && !isToken1) {
    throw new Error('Deposit token is not in the selected v4 pool');
  }

  // Prefer ERC20 wrapped over native for settlement simplicity unless currency is native
  const depositIsNativeCurrency =
    (isToken0 && poolKey.currency0.toLowerCase() === ZERO) ||
    (isToken1 && poolKey.currency1.toLowerCase() === ZERO);

  const effToken = depositIsNativeCurrency ? wrapped : depositToken;
  const eff = await getEffectiveDepositBalance(chainId, effToken);
  if (eff.effective <= 0n) {
    throw new Error(
      eff.isWrapped
        ? 'Hot wallet has 0 WETH/WBNB and no native left to wrap (after gas reserve)'
        : 'Hot wallet balance is 0 for deposit token',
    );
  }

  const depositAmount = parsePercentOfBalance(eff.effective, balancePercent);
  if (depositAmount <= 0n) throw new Error('Deposit amount is 0 — increase %');

  let wrap: WrapResult | undefined;
  // If pool uses wrapped ERC20 currency, wrap native as needed.
  // If pool uses native (address zero), we send value and skip wrap.
  if (!depositIsNativeCurrency) {
    const wrapResult = await ensureWrappedBalance(chainId, effToken, depositAmount);
    if (wrapResult) wrap = wrapResult;
  }

  pool = await loadV4Pool(chainId, poolKey);

  const { tickLower, tickUpper, edgeBufferTicks, side } = computeSingleSidedRange({
    currentTick: pool.tick,
    tickSpacing: pool.tickSpacing,
    widthPercent,
    depositIsToken0: isToken0,
    edgeBufferPercent,
  });

  console.log(
    `[v4 mint] tick=${pool.tick} spacing=${pool.tickSpacing} edgeBuf=${edgeBufferTicks} ` +
      `range=[${tickLower},${tickUpper}] side=${side} deposit=${isToken0 ? 'token0' : 'token1'} amt=${depositAmount}`,
  );

  assertOutOfRange({
    currentTick: pool.tick,
    tickLower,
    tickUpper,
    depositIsToken0: isToken0,
  });

  // Build SDK currencies (native = Ether so poolKey order matches address-zero)
  const c0 =
    poolKey.currency0.toLowerCase() === ZERO
      ? Ether.onChain(chainId)
      : new Token(chainId, poolKey.currency0, pool.token0.decimals, pool.token0.symbol);
  const c1 =
    poolKey.currency1.toLowerCase() === ZERO
      ? Ether.onChain(chainId)
      : new Token(chainId, poolKey.currency1, pool.token1.decimals, pool.token1.symbol);

  const v4Pool = new V4Pool(
    c0,
    c1,
    pool.fee,
    pool.tickSpacing,
    poolKey.hooks,
    pool.sqrtPriceX96.toString(),
    pool.liquidity.toString(),
    pool.tick,
  );

  const amount0Desired = isToken0 ? depositAmount : 0n;
  const amount1Desired = isToken1 ? depositAmount : 0n;

  const position = V4Position.fromAmounts({
    pool: v4Pool,
    tickLower,
    tickUpper,
    amount0: amount0Desired.toString(),
    amount1: amount1Desired.toString(),
    useFullPrecision: true,
  });

  const liquidity = BigInt(position.liquidity.toString());
  if (liquidity === 0n) {
    throw new Error('Computed liquidity is 0 — check range / amount');
  }

  // Max amounts: deposit + small buffer (single-sided other side 0)
  const amount0Max = isToken0 ? depositAmount : 0n;
  const amount1Max = isToken1 ? depositAmount : 0n;
  // uint128 max check
  const U128_MAX = (1n << 128n) - 1n;
  if (amount0Max > U128_MAX || amount1Max > U128_MAX) {
    throw new Error('Amount exceeds uint128');
  }

  // Approvals
  if (!depositIsNativeCurrency) {
    await ensurePermit2Allowance(chainId, depositToken, depositAmount);
  } else {
    // Still may need wrap nothing; native sent as msg.value
  }

  // Refresh tick
  pool = await loadV4Pool(chainId, poolKey);
  let finalLower = tickLower;
  let finalUpper = tickUpper;
  try {
    assertOutOfRange({
      currentTick: pool.tick,
      tickLower: finalLower,
      tickUpper: finalUpper,
      depositIsToken0: isToken0,
    });
  } catch {
    const rebuilt = computeSingleSidedRange({
      currentTick: pool.tick,
      tickSpacing: pool.tickSpacing,
      widthPercent,
      depositIsToken0: isToken0,
      edgeBufferPercent,
    });
    finalLower = rebuilt.tickLower;
    finalUpper = rebuilt.tickUpper;
  }

  // Rebuild liquidity if ticks changed
  let finalLiquidity = liquidity;
  if (finalLower !== tickLower || finalUpper !== tickUpper) {
    const pos2 = V4Position.fromAmounts({
      pool: new V4Pool(
        c0,
        c1,
        pool.fee,
        pool.tickSpacing,
        poolKey.hooks,
        pool.sqrtPriceX96.toString(),
        pool.liquidity.toString(),
        pool.tick,
      ),
      tickLower: finalLower,
      tickUpper: finalUpper,
      amount0: amount0Desired.toString(),
      amount1: amount1Desired.toString(),
      useFullPrecision: true,
    });
    finalLiquidity = BigInt(pos2.liquidity.toString());
  }

  const recipient = getHotWalletAddress();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const useNative = depositIsNativeCurrency;
  const unlockData = encodeMintUnlockData({
    poolKey,
    tickLower: finalLower,
    tickUpper: finalUpper,
    liquidity: finalLiquidity,
    amount0Max: amount0Max > 0n ? amount0Max : 0n,
    amount1Max: amount1Max > 0n ? amount1Max : 0n,
    recipient,
    useNative,
  });

  const wallet = getWalletClient(chainId);
  const client = getPublicClient(chainId);
  const posm = CHAINS[chainId].v4PositionManager;
  const value = useNative ? depositAmount : 0n;

  try {
    await client.simulateContract({
      address: posm,
      abi: v4PositionManagerAbi,
      functionName: 'modifyLiquidities',
      args: [unlockData, deadline],
      account: recipient,
      value,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[v4 mint simulate failed]', msg);
    throw new Error(
      `v4 mint would revert. tick=${pool.tick} range=[${finalLower},${finalUpper}] ` +
        `deposit=${isToken0 ? 'token0' : 'token1'}. ${msg.slice(0, 240)}`,
    );
  }

  const nextIdBefore = await client.readContract({
    address: posm,
    abi: v4PositionManagerAbi,
    functionName: 'nextTokenId',
  });

  const hash = await wallet.writeContract({
    address: posm,
    abi: v4PositionManagerAbi,
    functionName: 'modifyLiquidities',
    args: [unlockData, deadline],
    account: wallet.account!,
    chain: wallet.chain,
    value,
    gas: 1_200_000n,
  });

  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`v4 mint tx reverted: ${hash}`);
  }

  // tokenId = nextTokenId was assigned then incremented → minted id is nextIdBefore
  let tokenId = nextIdBefore;
  try {
    const owner = await client.readContract({
      address: posm,
      abi: v4PositionManagerAbi,
      functionName: 'ownerOf',
      args: [tokenId],
    });
    if (owner.toLowerCase() !== recipient.toLowerCase()) {
      // fallback: nextIdBefore - something; try nextIdBefore if still owned
      tokenId = nextIdBefore;
    }
  } catch {
    // try Transfer logs
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== posm.toLowerCase()) continue;
      try {
        const decoded = decodeEventLog({
          abi: v4PositionManagerAbi,
          data: log.data,
          topics: log.topics,
        });
        if (decoded.eventName === 'Transfer') {
          const args = decoded.args as { to: Address; tokenId: bigint };
          if (args.to?.toLowerCase() === recipient.toLowerCase()) {
            tokenId = args.tokenId;
          }
        }
      } catch {
        /* skip */
      }
    }
  }

  // Resolve display token addresses (map native → wrapped for ledger)
  const token0Addr =
    poolKey.currency0.toLowerCase() === ZERO ? wrapped : poolKey.currency0;
  const token1Addr =
    poolKey.currency1.toLowerCase() === ZERO ? wrapped : poolKey.currency1;

  return {
    protocol: 'v4',
    hash,
    tokenId,
    amount0: amount0Desired,
    amount1: amount1Desired,
    tickLower: finalLower,
    tickUpper: finalUpper,
    currentTick: pool.tick,
    depositToken,
    depositAmount,
    txLink: txUrl(chainId, hash),
    poolAddress: poolId,
    poolId,
    fee: poolKey.fee,
    token0: token0Addr,
    token1: token1Addr,
    wrap,
  };
}

export async function describeV4MintPreview(params: {
  chainId: SupportedChainId;
  poolId: Hex;
  poolKey: V4PoolKey;
  depositToken: Address;
  balancePercent: number;
  widthPercent: RangePreset;
  edgeBufferPercent?: number;
}): Promise<string> {
  const pool = await loadV4Pool(params.chainId, params.poolKey);
  const wrapped = CHAINS[params.chainId].wrapped;
  const isToken0 = currencyIsDeposit(params.poolKey.currency0, params.depositToken, wrapped);
  const depositIsNative =
    (isToken0 && params.poolKey.currency0.toLowerCase() === ZERO) ||
    (!isToken0 && params.poolKey.currency1.toLowerCase() === ZERO);
  const effToken = depositIsNative ? wrapped : params.depositToken;
  const depMeta = await getTokenMeta(params.chainId, effToken);
  const eff = await getEffectiveDepositBalance(params.chainId, effToken);
  const amount = parsePercentOfBalance(eff.effective, params.balancePercent);
  const amountHuman = humanToFloat(amount, depMeta.decimals);
  const px = (await getTokenPriceUsd(params.chainId, effToken)) ?? 0;
  const valueUsd = amountHuman * px;

  const { tickLower, tickUpper, side } = computeSingleSidedRange({
    currentTick: pool.tick,
    tickSpacing: pool.tickSpacing,
    widthPercent: params.widthPercent,
    depositIsToken0: isToken0,
    edgeBufferPercent: params.edgeBufferPercent ?? 1,
  });

  const range = formatCompactRange({
    chainId: params.chainId,
    token0: pool.token0.address === ZERO ? wrapped : pool.token0.address,
    token1: pool.token1.address === ZERO ? wrapped : pool.token1.address,
    decimals0: pool.token0.decimals,
    decimals1: pool.token1.decimals,
    symbol0: pool.token0.symbol,
    symbol1: pool.token1.symbol,
    tickLower,
    tickUpper,
    currentTick: pool.tick,
  });

  const cur = priceAtTick({
    chainId: params.chainId,
    token0: pool.token0.address === ZERO ? wrapped : pool.token0.address,
    token1: pool.token1.address === ZERO ? wrapped : pool.token1.address,
    decimals0: pool.token0.decimals,
    decimals1: pool.token1.decimals,
    symbol0: pool.token0.symbol,
    symbol1: pool.token1.symbol,
    tick: pool.tick,
  });
  const wrappedSet = new Set(['WETH', 'WBNB', 'ETH', 'BNB']);
  const useInverse =
    wrappedSet.has(pool.token0.symbol.toUpperCase()) ||
    wrappedSet.has(pool.token1.symbol.toUpperCase());
  const currentPriceStr = useInverse
    ? `${formatSubscriptPrice(cur.inverse)} ${pool.token0.symbol}/${pool.token1.symbol}`
    : `${formatSubscriptPrice(cur.price)} ${pool.token1.symbol}/${pool.token0.symbol}`;

  const sideNote = side === 'above' ? 'range ABOVE market' : 'range BELOW market';

  return (
    `Value deposited: ${formatUnits(amount, depMeta.decimals)} ${depMeta.symbol}` +
    ` (${params.balancePercent}% · ${formatUsd(valueUsd)})\n` +
    `Range: ${range}\n` +
    `Current price: ${currentPriceStr}\n` +
    `Pool: v4 ${pool.token0.symbol}/${pool.token1.symbol} ${(pool.fee / 10000).toFixed(2)}% · ${sideNote}`
  );
}

// ── Positions ────────────────────────────────────────────────────────

function decodeSigned24(raw: bigint): number {
  const masked = raw & 0xffffffn;
  if (masked & 0x800000n) {
    return Number(masked - 0x1000000n);
  }
  return Number(masked);
}

export function decodeV4PositionInfo(info: bigint): {
  tickLower: number;
  tickUpper: number;
} {
  return {
    tickLower: decodeSigned24(info >> 8n),
    tickUpper: decodeSigned24(info >> 32n),
  };
}

async function discoverV4TokenIds(chainId: SupportedChainId): Promise<bigint[]> {
  const owner = getHotWalletAddress();
  const posm = CHAINS[chainId].v4PositionManager;
  const ids = new Set<string>();

  // From our ledger
  for (const id of listTrackedTokenIds(chainId, 'open')) {
    ids.add(id);
  }

  // Alchemy NFT discovery
  const rpc = config.rpc[chainId];
  if (rpc.includes('alchemy.com') || rpc.includes('g.alchemy.com')) {
    try {
      const res = await fetch(rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'alchemy_getNFTs',
          params: [
            {
              owner,
              contractAddresses: [posm],
              withMetadata: false,
            },
          ],
        }),
      });
      const j = (await res.json()) as {
        result?: { ownedNfts?: { id?: { tokenId?: string }; tokenId?: string }[] };
      };
      for (const nft of j.result?.ownedNfts ?? []) {
        const raw = nft.id?.tokenId ?? nft.tokenId;
        if (raw) ids.add(BigInt(raw).toString());
      }
    } catch (e) {
      console.warn('[v4] alchemy NFT discover failed', e instanceof Error ? e.message : e);
    }
  }

  // Verify ownership
  const client = getPublicClient(chainId);
  const owned: bigint[] = [];
  for (const idStr of ids) {
    try {
      const id = BigInt(idStr);
      const o = await client.readContract({
        address: posm,
        abi: v4PositionManagerAbi,
        functionName: 'ownerOf',
        args: [id],
      });
      if (o.toLowerCase() === owner.toLowerCase()) owned.push(id);
    } catch {
      /* burned or invalid */
    }
  }
  return owned;
}

export async function getV4Position(
  chainId: SupportedChainId,
  tokenId: bigint,
): Promise<OnChainPosition | null> {
  const client = getPublicClient(chainId);
  const posm = CHAINS[chainId].v4PositionManager;

  let poolKeyRaw: {
    currency0: Address;
    currency1: Address;
    fee: number;
    tickSpacing: number;
    hooks: Address;
  };
  let info: bigint;
  let liquidity: bigint;

  try {
    const [poolAndInfo, liq] = await Promise.all([
      client.readContract({
        address: posm,
        abi: v4PositionManagerAbi,
        functionName: 'getPoolAndPositionInfo',
        args: [tokenId],
      }),
      client.readContract({
        address: posm,
        abi: v4PositionManagerAbi,
        functionName: 'getPositionLiquidity',
        args: [tokenId],
      }),
    ]);
    const pk = poolAndInfo[0];
    poolKeyRaw = {
      currency0: pk.currency0 as Address,
      currency1: pk.currency1 as Address,
      fee: Number(pk.fee),
      tickSpacing: Number(pk.tickSpacing),
      hooks: pk.hooks as Address,
    };
    info = poolAndInfo[1] as bigint;
    liquidity = liq as bigint;
  } catch {
    return null;
  }

  if (liquidity === 0n) return null;

  const { tickLower, tickUpper } = decodeV4PositionInfo(info);
  const wrapped = CHAINS[chainId].wrapped;
  const token0Addr =
    poolKeyRaw.currency0.toLowerCase() === ZERO ? wrapped : poolKeyRaw.currency0;
  const token1Addr =
    poolKeyRaw.currency1.toLowerCase() === ZERO ? wrapped : poolKeyRaw.currency1;

  const [meta0, meta1] = await Promise.all([
    getTokenMeta(chainId, token0Addr),
    getTokenMeta(chainId, token1Addr),
  ]);

  const poolId = computePoolId({
    currency0: poolKeyRaw.currency0,
    currency1: poolKeyRaw.currency1,
    fee: poolKeyRaw.fee,
    tickSpacing: poolKeyRaw.tickSpacing,
    hooks: poolKeyRaw.hooks,
  });

  let currentTick = 0;
  let amount0 = 0n;
  let amount1 = 0n;
  let inRange = false;
  let sqrtPriceX96 = 0n;
  let poolLiq = 0n;

  try {
    const [slot0, liq] = await Promise.all([
      client.readContract({
        address: CHAINS[chainId].v4StateView,
        abi: stateViewAbi,
        functionName: 'getSlot0',
        args: [poolId],
      }),
      client.readContract({
        address: CHAINS[chainId].v4StateView,
        abi: stateViewAbi,
        functionName: 'getLiquidity',
        args: [poolId],
      }),
    ]);
    sqrtPriceX96 = slot0[0] as bigint;
    currentTick = Number(slot0[1]);
    poolLiq = liq as bigint;
    inRange = currentTick >= tickLower && currentTick < tickUpper;

    const t0 = new Token(chainId, token0Addr, meta0.decimals, meta0.symbol);
    const t1 = new Token(chainId, token1Addr, meta1.decimals, meta1.symbol);
    const v4Pool = new V4Pool(
      t0,
      t1,
      poolKeyRaw.fee,
      poolKeyRaw.tickSpacing,
      poolKeyRaw.hooks,
      sqrtPriceX96.toString(),
      poolLiq.toString(),
      currentTick,
    );
    const position = new V4Position({
      pool: v4Pool,
      liquidity: liquidity.toString(),
      tickLower,
      tickUpper,
    });
    amount0 = BigInt(position.amount0.quotient.toString());
    amount1 = BigInt(position.amount1.quotient.toString());
  } catch (e) {
    console.warn('[v4 position amounts]', tokenId.toString(), e instanceof Error ? e.message : e);
  }

  const a0 = humanToFloat(amount0, meta0.decimals);
  const a1 = humanToFloat(amount1, meta1.decimals);
  const [p0, p1] = await Promise.all([
    getTokenPriceUsd(chainId, token0Addr),
    getTokenPriceUsd(chainId, token1Addr),
  ]);
  const valueUsd = a0 * (p0 ?? 0) + a1 * (p1 ?? 0);

  return {
    tokenId,
    chainId,
    protocol: 'v4',
    token0: token0Addr,
    token1: token1Addr,
    fee: poolKeyRaw.fee,
    tickLower,
    tickUpper,
    liquidity,
    tokensOwed0: 0n,
    tokensOwed1: 0n,
    symbol0: meta0.symbol,
    symbol1: meta1.symbol,
    decimals0: meta0.decimals,
    decimals1: meta1.decimals,
    amount0,
    amount1,
    inRange,
    currentTick,
    poolAddress: poolId as unknown as Address,
    valueUsd,
    unclaimedFeesUsd: 0,
    amount0Human: a0,
    amount1Human: a1,
    poolKey: poolKeyRaw,
    poolId,
  };
}

export async function listV4Positions(chainId: SupportedChainId): Promise<OnChainPosition[]> {
  const ids = await discoverV4TokenIds(chainId);
  const out: OnChainPosition[] = [];
  for (const id of ids) {
    const p = await getV4Position(chainId, id);
    if (p) out.push(p);
  }
  return out;
}

// ── Close ────────────────────────────────────────────────────────────

export type V4CloseResult = {
  protocol: 'v4';
  hash: Hash;
  tokenId: bigint;
  amount0: bigint;
  amount1: bigint;
  amount0Human: number;
  amount1Human: number;
  withdrawalUsd: number;
  feesPortionUsd: number;
  txLink: string;
  token0: Address;
  token1: Address;
  symbol0: string;
  symbol1: string;
};

export async function closeV4Position(
  chainId: SupportedChainId,
  tokenId: bigint,
): Promise<V4CloseResult> {
  const pos = await getV4Position(chainId, tokenId);
  if (!pos || !pos.poolKey) throw new Error(`v4 position #${tokenId} not found or empty`);

  const client = getPublicClient(chainId);
  const wallet = getWalletClient(chainId);
  const posm = CHAINS[chainId].v4PositionManager;
  const recipient = getHotWalletAddress();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);

  const unlockData = encodeBurnUnlockData({
    tokenId,
    amount0Min: 0n,
    amount1Min: 0n,
    currency0: pos.poolKey.currency0,
    currency1: pos.poolKey.currency1,
    recipient,
  });

  try {
    await client.simulateContract({
      address: posm,
      abi: v4PositionManagerAbi,
      functionName: 'modifyLiquidities',
      args: [unlockData, deadline],
      account: recipient,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`v4 close would revert: ${msg.slice(0, 240)}`);
  }

  const hash = await wallet.writeContract({
    address: posm,
    abi: v4PositionManagerAbi,
    functionName: 'modifyLiquidities',
    args: [unlockData, deadline],
    account: wallet.account!,
    chain: wallet.chain,
    gas: 800_000n,
  });

  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`v4 close tx failed: ${hash}`);
  }

  const amount0 = pos.amount0;
  const amount1 = pos.amount1;
  const a0 = pos.amount0Human;
  const a1 = pos.amount1Human;
  const [p0, p1] = await Promise.all([
    getTokenPriceUsd(chainId, pos.token0),
    getTokenPriceUsd(chainId, pos.token1),
  ]);
  const withdrawalUsd = a0 * (p0 ?? 0) + a1 * (p1 ?? 0);

  return {
    protocol: 'v4',
    hash,
    tokenId,
    amount0,
    amount1,
    amount0Human: a0,
    amount1Human: a1,
    withdrawalUsd,
    feesPortionUsd: 0,
    txLink: txUrl(chainId, hash),
    token0: pos.token0,
    token1: pos.token1,
    symbol0: pos.symbol0,
    symbol1: pos.symbol1,
  };
}

// silence unused imports that may be useful later
void nearestUsableTick;
void TickMath;
void formatAge;
void formatEthVal;
void uniswapPositionUrl;
void getPositionOpenedAt;
void computePositionPnl;
