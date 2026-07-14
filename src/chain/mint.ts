import {
  maxUint256,
  type Address,
  type Hash,
  decodeEventLog,
} from 'viem';
import { CHAINS, type SupportedChainId, txUrl } from '../config.js';
import { erc20Abi, npmAbi } from './abis.js';
import { getHotWalletAddress, getPublicClient, getWalletClient } from './clients.js';
import { loadPool } from './pools.js';
import { assertOutOfRange, computeSingleSidedRange } from './ticks.js';
import {
  formatUnits,
  getTokenMeta,
  resolveDepositAmount,
  humanToFloat,
  type SizeMode,
} from './tokens.js';
import {
  ensureWrappedBalance,
  getEffectiveDepositBalance,
  type WrapResult,
} from './wrap.js';
import { formatCompactRange, formatSpotPrice } from './prices.js';
import { getTokenPriceUsd, formatUsd } from '../price/dexscreener.js';

export type MintParams = {
  chainId: SupportedChainId;
  poolAddress: Address | string;
  depositToken: Address;
  balancePercent: number;
  /** percent (default) or fixed deposit-token amount */
  sizeMode?: SizeMode;
  fixedAmountHuman?: number;
  widthPercent: number;
  /** Near-edge buffer below/above market in % price (default 0 = tightest) */
  edgeBufferPercent?: number;
};

export type MintResult = {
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
  poolAddress: Address | string;
  fee: number;
  token0: Address;
  token1: Address;
  wrap?: WrapResult;
  protocol?: 'v3' | 'v4';
};

async function ensureAllowance(
  chainId: SupportedChainId,
  token: Address,
  spender: Address,
  amount: bigint,
): Promise<void> {
  const client = getPublicClient(chainId);
  const wallet = getWalletClient(chainId);
  const owner = getHotWalletAddress();
  const current = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [owner, spender],
  });
  if (current >= amount) return;

  const hash = await wallet.writeContract({
    address: token,
    abi: erc20Abi,
    functionName: 'approve',
    args: [spender, maxUint256],
    account: wallet.account!,
    chain: wallet.chain,
  });
  await client.waitForTransactionReceipt({ hash });
}

export type MintParamsWithProtocol = MintParams & {
  protocol?: 'v3' | 'v4';
  poolKey?: import('./v4.js').V4PoolKey;
  poolId?: import('viem').Hex;
};

export async function mintSingleSided(params: MintParamsWithProtocol): Promise<MintResult> {
  if (params.protocol === 'v4' && params.poolKey && params.poolId) {
    const { mintV4SingleSided } = await import('./v4.js');
    const r = await mintV4SingleSided({
      chainId: params.chainId,
      poolId: params.poolId,
      poolKey: params.poolKey,
      depositToken: params.depositToken,
      balancePercent: params.balancePercent,
      sizeMode: params.sizeMode,
      fixedAmountHuman: params.fixedAmountHuman,
      widthPercent: params.widthPercent,
      edgeBufferPercent: params.edgeBufferPercent,
    });
    return {
      hash: r.hash,
      tokenId: r.tokenId,
      amount0: r.amount0,
      amount1: r.amount1,
      tickLower: r.tickLower,
      tickUpper: r.tickUpper,
      currentTick: r.currentTick,
      depositToken: r.depositToken,
      depositAmount: r.depositAmount,
      txLink: r.txLink,
      poolAddress: r.poolAddress,
      fee: r.fee,
      token0: r.token0,
      token1: r.token1,
      wrap: r.wrap,
      protocol: 'v4',
    };
  }

  const {
    chainId,
    poolAddress,
    depositToken,
    balancePercent,
    sizeMode = 'percent',
    fixedAmountHuman = 0.1,
    widthPercent,
    edgeBufferPercent = 0,
  } = params;

  const v3PoolAddress = poolAddress as Address;

  // Fresh pool state right before building ticks (avoid stale price → in-range mint)
  let pool = await loadPool(chainId, v3PoolAddress);
  const depositLower = depositToken.toLowerCase();
  const isToken0 = pool.token0.address.toLowerCase() === depositLower;
  const isToken1 = pool.token1.address.toLowerCase() === depositLower;
  if (!isToken0 && !isToken1) {
    const depMeta = await getTokenMeta(chainId, depositToken).catch(() => null);
    const depSym = depMeta?.symbol ?? depositToken.slice(0, 10);
    throw new Error(
      `Deposit ${depSym} is not in pool ${pool.token0.symbol}/${pool.token1.symbol}. ` +
        `Pick a ${pool.token0.symbol.includes('WETH') || pool.token0.symbol.includes('WBNB') || pool.token1.symbol.includes('WETH') || pool.token1.symbol.includes('WBNB') ? 'WETH' : 'stable'} deposit or change deposit mode in /settings. ` +
        `(Auto-wrap only helps when deposit is WETH/WBNB and you hold native.)`,
    );
  }

  const eff = await getEffectiveDepositBalance(chainId, depositToken);
  if (eff.effective <= 0n) {
    throw new Error(
      eff.isWrapped
        ? 'Hot wallet has 0 WETH/WBNB and no native left to wrap (after gas reserve)'
        : 'Hot wallet balance is 0 for deposit token',
    );
  }

  const depMetaEarly = await getTokenMeta(chainId, depositToken);
  const depositAmount = resolveDepositAmount(eff.effective, {
    sizeMode,
    balancePercent,
    fixedAmountHuman,
    decimals: depMetaEarly.decimals,
    symbol: depMetaEarly.symbol,
  });

  let wrap: WrapResult | undefined;
  const wrapResult = await ensureWrappedBalance(chainId, depositToken, depositAmount);
  if (wrapResult) wrap = wrapResult;

  // Re-load tick after wrap (time passed)
  pool = await loadPool(chainId, v3PoolAddress);

  const { tickLower, tickUpper, edgeBufferTicks, side } = computeSingleSidedRange({
    currentTick: pool.tick,
    tickSpacing: pool.tickSpacing,
    widthPercent,
    depositIsToken0: isToken0,
    edgeBufferPercent,
  });

  console.log(
    `[mint] tick=${pool.tick} spacing=${pool.tickSpacing} edgeBuf=${edgeBufferTicks} ` +
      `range=[${tickLower},${tickUpper}] side=${side} deposit=${isToken0 ? 'token0' : 'token1'} amt=${depositAmount}`,
  );

  // Final safety: refuse if range would not be single-sided
  assertOutOfRange({
    currentTick: pool.tick,
    tickLower,
    tickUpper,
    depositIsToken0: isToken0,
  });

  // Single-sided: only one amount; min=0 avoids false slippage reverts
  const amount0Desired = isToken0 ? depositAmount : 0n;
  const amount1Desired = isToken1 ? depositAmount : 0n;
  const amount0Min = 0n;
  const amount1Min = 0n;

  if (amount0Desired === 0n && amount1Desired === 0n) {
    throw new Error('Both desired amounts are 0');
  }

  const npm = CHAINS[chainId].npm;
  await ensureAllowance(chainId, depositToken, npm, depositAmount);

  // Refresh tick once more right before submit (price may have moved)
  pool = await loadPool(chainId, v3PoolAddress);
  assertOutOfRange({
    currentTick: pool.tick,
    tickLower,
    tickUpper,
    depositIsToken0: isToken0,
  });

  // If price moved toward range, rebuild once with fresh tick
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
    console.log(`[mint] rebuilt range after price move → [${finalLower},${finalUpper}] tick=${pool.tick}`);
  }

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const recipient = getHotWalletAddress();
  const wallet = getWalletClient(chainId);
  const client = getPublicClient(chainId);

  const mintArgs = {
    token0: pool.token0.address,
    token1: pool.token1.address,
    fee: pool.fee,
    tickLower: finalLower,
    tickUpper: finalUpper,
    amount0Desired,
    amount1Desired,
    amount0Min,
    amount1Min,
    recipient,
    deadline,
  } as const;

  try {
    await client.simulateContract({
      address: npm,
      abi: npmAbi,
      functionName: 'mint',
      args: [mintArgs],
      account: recipient,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[mint simulate failed]', msg);
    throw new Error(
      `Mint would revert (range below market, single-sided). ` +
        `tick=${pool.tick} range=[${finalLower},${finalUpper}] ` +
        `deposit=${isToken0 ? 'token0' : 'token1'}. ` +
        `Try a larger % or more balance. Underlying: ${msg.slice(0, 200)}`,
    );
  }

  const hash = await wallet.writeContract({
    address: npm,
    abi: npmAbi,
    functionName: 'mint',
    args: [mintArgs],
    account: wallet.account!,
    chain: wallet.chain,
    gas: 900_000n,
  });

  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`Mint tx reverted on-chain: ${hash}`);
  }

  let tokenId = 0n;
  let amount0 = amount0Desired;
  let amount1 = amount1Desired;

  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== npm.toLowerCase()) continue;
    try {
      const decoded = decodeEventLog({
        abi: npmAbi,
        data: log.data,
        topics: log.topics,
      });
      if (decoded.eventName === 'IncreaseLiquidity') {
        const args = decoded.args as {
          tokenId: bigint;
          amount0: bigint;
          amount1: bigint;
        };
        tokenId = args.tokenId;
        amount0 = args.amount0;
        amount1 = args.amount1;
      }
    } catch {
      // skip
    }
  }

  if (tokenId === 0n) {
    const bal = await client.readContract({
      address: npm,
      abi: npmAbi,
      functionName: 'balanceOf',
      args: [recipient],
    });
    if (bal > 0n) {
      tokenId = await client.readContract({
        address: npm,
        abi: npmAbi,
        functionName: 'tokenOfOwnerByIndex',
        args: [recipient, bal - 1n],
      });
    }
  }

  return {
    hash,
    tokenId,
    amount0,
    amount1,
    tickLower: finalLower,
    tickUpper: finalUpper,
    currentTick: pool.tick,
    depositToken,
    depositAmount,
    txLink: txUrl(chainId, hash),
    poolAddress,
    fee: pool.fee,
    token0: pool.token0.address,
    token1: pool.token1.address,
    wrap,
  };
}

/**
 * Confirmation detail for mint: value deposited, range, current price.
 */
export async function describeMintPreview(params: {
  chainId: SupportedChainId;
  poolAddress: Address | string;
  depositToken: Address;
  balancePercent: number;
  sizeMode?: SizeMode;
  fixedAmountHuman?: number;
  widthPercent: number;
  edgeBufferPercent?: number;
  protocol?: 'v3' | 'v4';
  poolKey?: import('./v4.js').V4PoolKey;
  poolId?: import('viem').Hex;
}): Promise<string> {
  if (params.protocol === 'v4' && params.poolKey && params.poolId) {
    const { describeV4MintPreview } = await import('./v4.js');
    return describeV4MintPreview({
      chainId: params.chainId,
      poolId: params.poolId,
      poolKey: params.poolKey,
      depositToken: params.depositToken,
      balancePercent: params.balancePercent,
      sizeMode: params.sizeMode,
      fixedAmountHuman: params.fixedAmountHuman,
      widthPercent: params.widthPercent,
      edgeBufferPercent: params.edgeBufferPercent,
    });
  }

  const pool = await loadPool(params.chainId, params.poolAddress as Address);
  const depMeta = await getTokenMeta(params.chainId, params.depositToken);
  const eff = await getEffectiveDepositBalance(params.chainId, params.depositToken);
  const amount = resolveDepositAmount(eff.effective, {
    sizeMode: params.sizeMode ?? 'percent',
    balancePercent: params.balancePercent,
    fixedAmountHuman: params.fixedAmountHuman ?? 0.1,
    decimals: depMeta.decimals,
    symbol: depMeta.symbol,
  });
  const amountHuman = humanToFloat(amount, depMeta.decimals);
  const px = (await getTokenPriceUsd(params.chainId, params.depositToken)) ?? 0;
  const valueUsd = amountHuman * px;
  const sizeLabel =
    (params.sizeMode ?? 'percent') === 'fixed'
      ? `${params.fixedAmountHuman ?? 0.1} fixed`
      : `${params.balancePercent}%`;

  const isToken0 = pool.token0.address.toLowerCase() === params.depositToken.toLowerCase();
  const { tickLower, tickUpper, side } = computeSingleSidedRange({
    currentTick: pool.tick,
    tickSpacing: pool.tickSpacing,
    widthPercent: params.widthPercent,
    depositIsToken0: isToken0,
    edgeBufferPercent: params.edgeBufferPercent ?? 0,
  });

  const range = formatCompactRange({
    chainId: params.chainId,
    token0: pool.token0.address,
    token1: pool.token1.address,
    decimals0: pool.token0.decimals,
    decimals1: pool.token1.decimals,
    symbol0: pool.token0.symbol,
    symbol1: pool.token1.symbol,
    tickLower,
    tickUpper,
    currentTick: pool.tick,
  });

  const currentPriceStr = formatSpotPrice({
    chainId: params.chainId,
    token0: pool.token0.address,
    token1: pool.token1.address,
    decimals0: pool.token0.decimals,
    decimals1: pool.token1.decimals,
    symbol0: pool.token0.symbol,
    symbol1: pool.token1.symbol,
    tick: pool.tick,
  });

  const sideNote = side === 'above' ? 'range ABOVE market' : 'range BELOW market';
  const wrapNote =
    eff.isWrapped && amount > eff.erc20
      ? `\nAuto-wrap: ${formatUnits(amount - eff.erc20, 18)} native → ${depMeta.symbol}`
      : '';

  return (
    `Value deposited: ${formatUnits(amount, depMeta.decimals)} ${depMeta.symbol}` +
    ` (${sizeLabel} · ${formatUsd(valueUsd)})\n` +
    `Range: ${range}\n` +
    `Current price: ${currentPriceStr}\n` +
    `Pool: ${pool.token0.symbol}/${pool.token1.symbol} ${(pool.fee / 10000).toFixed(2)}% · ${sideNote}` +
    wrapNote
  );
}
