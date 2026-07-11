import { encodeFunctionData, type Address, type Hash } from 'viem';
import { CHAINS, type SupportedChainId, txUrl } from '../config.js';
import { npmAbi } from './abis.js';
import { getHotWalletAddress, getPublicClient, getWalletClient } from './clients.js';
import { getPosition } from './positions.js';
import { humanToFloat } from './tokens.js';
import { getTokenPriceUsd } from '../price/dexscreener.js';

export type CloseResult = {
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

const MAX_UINT128 = (1n << 128n) - 1n;

export async function closePosition(
  chainId: SupportedChainId,
  tokenId: bigint,
  protocol: 'v3' | 'v4' = 'v3',
): Promise<CloseResult> {
  if (protocol === 'v4') {
    const { closeV4Position } = await import('./v4.js');
    const r = await closeV4Position(chainId, tokenId);
    return {
      hash: r.hash,
      tokenId: r.tokenId,
      amount0: r.amount0,
      amount1: r.amount1,
      amount0Human: r.amount0Human,
      amount1Human: r.amount1Human,
      withdrawalUsd: r.withdrawalUsd,
      feesPortionUsd: r.feesPortionUsd,
      txLink: r.txLink,
      token0: r.token0,
      token1: r.token1,
      symbol0: r.symbol0,
      symbol1: r.symbol1,
    };
  }

  const pos = await getPosition(chainId, tokenId);
  if (!pos) throw new Error(`Position #${tokenId} not found or already empty`);

  const npm = CHAINS[chainId].npm;
  const recipient = getHotWalletAddress();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const client = getPublicClient(chainId);
  const wallet = getWalletClient(chainId);

  const calls: `0x${string}`[] = [];

  if (pos.liquidity > 0n) {
    calls.push(
      encodeFunctionData({
        abi: npmAbi,
        functionName: 'decreaseLiquidity',
        args: [
          {
            tokenId,
            liquidity: pos.liquidity,
            amount0Min: 0n,
            amount1Min: 0n,
            deadline,
          },
        ],
      }),
    );
  }

  calls.push(
    encodeFunctionData({
      abi: npmAbi,
      functionName: 'collect',
      args: [
        {
          tokenId,
          recipient,
          amount0Max: MAX_UINT128,
          amount1Max: MAX_UINT128,
        },
      ],
    }),
  );

  // Burn only if fully closed after collect — try burn in same multicall;
  // if burn fails when liquidity residual, mint already collected principal.
  calls.push(
    encodeFunctionData({
      abi: npmAbi,
      functionName: 'burn',
      args: [tokenId],
    }),
  );

  // Prefer multicall without burn first if burn might fail; do two-step safely:
  // 1) decrease + collect  2) try burn
  const safeCalls = calls.slice(0, 2);

  await client.simulateContract({
    address: npm,
    abi: npmAbi,
    functionName: 'multicall',
    args: [safeCalls],
    account: recipient,
  });

  const hash = await wallet.writeContract({
    address: npm,
    abi: npmAbi,
    functionName: 'multicall',
    args: [safeCalls],
    account: wallet.account!,
    chain: wallet.chain,
  });

  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`Close tx failed: ${hash}`);
  }

  // Try burn separately (ignore failure if tokens still owed)
  try {
    const burnHash = await wallet.writeContract({
      address: npm,
      abi: npmAbi,
      functionName: 'burn',
      args: [tokenId],
      account: wallet.account!,
      chain: wallet.chain,
    });
    await client.waitForTransactionReceipt({ hash: burnHash });
  } catch {
    // NFT may remain with 0 liquidity — OK
  }

  // Re-read was empty; estimate withdrawal as previous amounts + unclaimed
  const amount0 = pos.amount0 + pos.tokensOwed0;
  const amount1 = pos.amount1 + pos.tokensOwed1;
  const a0 = humanToFloat(amount0, pos.decimals0);
  const a1 = humanToFloat(amount1, pos.decimals1);
  const [p0, p1] = await Promise.all([
    getTokenPriceUsd(chainId, pos.token0),
    getTokenPriceUsd(chainId, pos.token1),
  ]);
  const withdrawalUsd = a0 * (p0 ?? 0) + a1 * (p1 ?? 0);
  const feesPortionUsd = pos.unclaimedFeesUsd;

  return {
    hash,
    tokenId,
    amount0,
    amount1,
    amount0Human: a0,
    amount1Human: a1,
    withdrawalUsd,
    feesPortionUsd,
    txLink: txUrl(chainId, hash),
    token0: pos.token0,
    token1: pos.token1,
    symbol0: pos.symbol0,
    symbol1: pos.symbol1,
  };
}
