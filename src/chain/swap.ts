import {
  encodeFunctionData,
  maxUint256,
  type Address,
  type Hash,
} from 'viem';
import { CHAINS, FEE_TIERS, type SupportedChainId, txUrl } from '../config.js';
import { erc20Abi, factoryAbi, poolAbi } from './abis.js';
import { getHotWalletAddress, getPublicClient, getWalletClient } from './clients.js';
import { formatUnits, getTokenMeta, humanToFloat } from './tokens.js';
import { weth9Abi } from './wrap.js';
import { getTokenPriceUsd, formatUsd } from '../price/dexscreener.js';

/** SwapRouter02 exactInputSingle (no deadline field) */
const swapRouter02Abi = [
  {
    type: 'function',
    name: 'exactInputSingle',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'tokenIn', type: 'address' },
          { name: 'tokenOut', type: 'address' },
          { name: 'fee', type: 'uint24' },
          { name: 'recipient', type: 'address' },
          { name: 'amountIn', type: 'uint256' },
          { name: 'amountOutMinimum', type: 'uint256' },
          { name: 'sqrtPriceLimitX96', type: 'uint160' },
        ],
      },
    ],
    outputs: [{ name: 'amountOut', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'multicall',
    stateMutability: 'payable',
    inputs: [{ name: 'data', type: 'bytes[]' }],
    outputs: [{ type: 'bytes[]' }],
  },
  {
    type: 'function',
    name: 'unwrapWETH9',
    stateMutability: 'payable',
    inputs: [
      { name: 'amountMinimum', type: 'uint256' },
      { name: 'recipient', type: 'address' },
    ],
    outputs: [],
  },
] as const;

const ZERO = '0x0000000000000000000000000000000000000000';

export type SwapPreview = {
  tokenIn: Address;
  symbol: string;
  decimals: number;
  amountIn: bigint;
  amountInHuman: number;
  valueUsd: number;
  fee: number;
  poolAddress: Address;
  estimatedOutHuman?: number;
};

/** Find deepest Uniswap v3 pool between token and WETH/WBNB */
export async function findBestPoolToWrapped(
  chainId: SupportedChainId,
  token: Address,
): Promise<{ pool: Address; fee: number; liquidity: bigint } | null> {
  const client = getPublicClient(chainId);
  const factory = CHAINS[chainId].factory;
  const wrapped = CHAINS[chainId].wrapped;
  let best: { pool: Address; fee: number; liquidity: bigint } | null = null;

  for (const fee of FEE_TIERS) {
    try {
      const pool = await client.readContract({
        address: factory,
        abi: factoryAbi,
        functionName: 'getPool',
        args: [token, wrapped, fee],
      });
      if (!pool || pool.toLowerCase() === ZERO) continue;
      const liq = await client.readContract({
        address: pool as Address,
        abi: poolAbi,
        functionName: 'liquidity',
      });
      if (!best || liq > best.liquidity) {
        best = { pool: pool as Address, fee, liquidity: liq as bigint };
      }
    } catch {
      /* skip fee tier */
    }
  }
  return best;
}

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

export async function previewSwapToNative(
  chainId: SupportedChainId,
  token: Address,
  amountIn?: bigint,
): Promise<SwapPreview> {
  const meta = await getTokenMeta(chainId, token);
  const client = getPublicClient(chainId);
  const owner = getHotWalletAddress();
  const bal = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [owner],
  });
  const amt = amountIn != null && amountIn > 0n ? amountIn : bal;
  if (amt <= 0n) throw new Error(`No balance of ${meta.symbol}`);

  const pool = await findBestPoolToWrapped(chainId, token);
  if (!pool || pool.liquidity === 0n) {
    throw new Error(`No Uniswap v3 pool ${meta.symbol}→${CHAINS[chainId].wrappedSymbol}`);
  }

  const human = humanToFloat(amt, meta.decimals);
  const px = (await getTokenPriceUsd(chainId, token)) ?? 0;

  return {
    tokenIn: token,
    symbol: meta.symbol,
    decimals: meta.decimals,
    amountIn: amt,
    amountInHuman: human,
    valueUsd: human * px,
    fee: pool.fee,
    poolAddress: pool.pool,
  };
}

/**
 * Swap 100% of token → WETH/WBNB via SwapRouter02, then unwrap to native ETH/BNB.
 */
export async function swapTokenToNative(
  chainId: SupportedChainId,
  token: Address,
  amountIn?: bigint,
  slippageBps = 300, // 3% default for thin meme pools
): Promise<{ hash: Hash; txLink: string; amountIn: bigint; symbol: string }> {
  const preview = await previewSwapToNative(chainId, token, amountIn);
  const router = CHAINS[chainId].swapRouter02;
  const wrapped = CHAINS[chainId].wrapped;
  const owner = getHotWalletAddress();
  const wallet = getWalletClient(chainId);
  const client = getPublicClient(chainId);

  await ensureAllowance(chainId, token, router, preview.amountIn);

  // amountOutMinimum: 0 for simplicity on thin pools is dangerous;
  // use 0 with user confirm, or rough min from USD if we had eth out estimate
  const amountOutMinimum = 0n;

  const swapData = encodeFunctionData({
    abi: swapRouter02Abi,
    functionName: 'exactInputSingle',
    args: [
      {
        tokenIn: token,
        tokenOut: wrapped,
        fee: preview.fee,
        recipient: router, // keep WETH on router for unwrap
        amountIn: preview.amountIn,
        amountOutMinimum,
        sqrtPriceLimitX96: 0n,
      },
    ],
  });

  const unwrapData = encodeFunctionData({
    abi: swapRouter02Abi,
    functionName: 'unwrapWETH9',
    args: [0n, owner],
  });

  // Simulate multicall
  try {
    await client.simulateContract({
      address: router,
      abi: swapRouter02Abi,
      functionName: 'multicall',
      args: [[swapData, unwrapData]],
      account: owner,
    });
  } catch (e) {
    // Fallback: swap to wallet then unwrap separately
    console.warn('[swap] multicall sim failed, trying single swap to wallet', e);
    await client.simulateContract({
      address: router,
      abi: swapRouter02Abi,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: token,
          tokenOut: wrapped,
          fee: preview.fee,
          recipient: owner,
          amountIn: preview.amountIn,
          amountOutMinimum,
          sqrtPriceLimitX96: 0n,
        },
      ],
      account: owner,
    });

    const hash1 = await wallet.writeContract({
      address: router,
      abi: swapRouter02Abi,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: token,
          tokenOut: wrapped,
          fee: preview.fee,
          recipient: owner,
          amountIn: preview.amountIn,
          amountOutMinimum,
          sqrtPriceLimitX96: 0n,
        },
      ],
      account: wallet.account!,
      chain: wallet.chain,
      gas: 500_000n,
    });
    await client.waitForTransactionReceipt({ hash: hash1 });

    const wbal = await client.readContract({
      address: wrapped,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    });
    if (wbal > 0n) {
      const hash2 = await wallet.writeContract({
        address: wrapped,
        abi: weth9Abi,
        functionName: 'withdraw',
        args: [wbal],
        account: wallet.account!,
        chain: wallet.chain,
      });
      await client.waitForTransactionReceipt({ hash: hash2 });
    }

    return {
      hash: hash1,
      txLink: txUrl(chainId, hash1),
      amountIn: preview.amountIn,
      symbol: preview.symbol,
    };
  }

  const hash = await wallet.writeContract({
    address: router,
    abi: swapRouter02Abi,
    functionName: 'multicall',
    args: [[swapData, unwrapData]],
    account: wallet.account!,
    chain: wallet.chain,
    gas: 600_000n,
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`Swap tx reverted: ${hash}`);
  }

  return {
    hash,
    txLink: txUrl(chainId, hash),
    amountIn: preview.amountIn,
    symbol: preview.symbol,
  };
}

export function formatSwapPreview(p: SwapPreview, chainId: SupportedChainId): string {
  return (
    `Swap ${formatUnits(p.amountIn, p.decimals)} ${p.symbol} → ${CHAINS[chainId].nativeSymbol}\n` +
    `Value ~${formatUsd(p.valueUsd)}\n` +
    `Pool fee ${(p.fee / 10000).toFixed(2)}%\n` +
    `Slippage: open (thin pools)\n` +
    `Router: SwapRouter02`
  );
}
