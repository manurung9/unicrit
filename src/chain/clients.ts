import {
  createPublicClient,
  createWalletClient,
  http,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bsc } from 'viem/chains';
import { config, type SupportedChainId, CHAINS } from '../config.js';

export const robinhood = {
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: {
    default: { http: [CHAINS[4663].defaultRpc] },
  },
  blockExplorers: {
    default: { name: 'Blockscout', url: CHAINS[4663].explorer },
  },
} as const satisfies Chain;

const chainMap: Record<SupportedChainId, Chain> = {
  4663: robinhood,
  56: bsc,
};

const account = privateKeyToAccount(config.privateKey);

type AppPublicClient = PublicClient<Transport, Chain>;
type AppWalletClient = WalletClient<Transport, Chain, Account>;

const publicClients = new Map<SupportedChainId, AppPublicClient>();
const walletClients = new Map<SupportedChainId, AppWalletClient>();

const RPC_TIMEOUT_MS = 12_000;

export function getPublicClient(chainId: SupportedChainId): AppPublicClient {
  let c = publicClients.get(chainId);
  if (!c) {
    c = createPublicClient({
      chain: chainMap[chainId],
      transport: http(config.rpc[chainId], {
        timeout: RPC_TIMEOUT_MS,
        retryCount: 1,
        retryDelay: 500,
      }),
    });
    publicClients.set(chainId, c);
  }
  return c;
}

export function getWalletClient(chainId: SupportedChainId): AppWalletClient {
  let c = walletClients.get(chainId);
  if (!c) {
    c = createWalletClient({
      account,
      chain: chainMap[chainId],
      transport: http(config.rpc[chainId], {
        timeout: RPC_TIMEOUT_MS,
        retryCount: 1,
        retryDelay: 500,
      }),
    });
    walletClients.set(chainId, c);
  }
  return c;
}

export function getHotWalletAddress(): Address {
  return account.address;
}

export function getAccount(): Account {
  return account;
}

export type { Hex };
