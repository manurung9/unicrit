import fs from 'node:fs';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';

export type HotWalletFile = {
  address: Address;
  privateKey: Hex;
  createdAt: string;
  note: string;
};

const DEFAULT_WALLET_PATH = './data/hot-wallet.json';

function normalizePk(pk: string): Hex {
  const p = (pk.startsWith('0x') ? pk : `0x${pk}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(p)) {
    throw new Error('PRIVATE_KEY must be a 32-byte hex key');
  }
  return p;
}

/**
 * Resolve hot-wallet private key:
 * 1. `PRIVATE_KEY` env if set
 * 2. Existing `data/hot-wallet.json` (or WALLET_PATH)
 * 3. Auto-generate on first run, write to disk, log address
 */
export function resolvePrivateKey(): {
  privateKey: Hex;
  address: Address;
  source: 'env' | 'file' | 'generated';
  walletPath: string;
} {
  const walletPath = path.resolve(process.env.WALLET_PATH ?? DEFAULT_WALLET_PATH);

  const fromEnv = process.env.PRIVATE_KEY?.trim();
  if (fromEnv) {
    const privateKey = normalizePk(fromEnv);
    const account = privateKeyToAccount(privateKey);
    return {
      privateKey,
      address: account.address,
      source: 'env',
      walletPath,
    };
  }

  if (fs.existsSync(walletPath)) {
    const raw = JSON.parse(fs.readFileSync(walletPath, 'utf8')) as HotWalletFile;
    if (!raw.privateKey) throw new Error(`Invalid wallet file (missing privateKey): ${walletPath}`);
    const privateKey = normalizePk(raw.privateKey);
    const account = privateKeyToAccount(privateKey);
    return {
      privateKey,
      address: account.address,
      source: 'file',
      walletPath,
    };
  }

  // First run — generate and persist
  fs.mkdirSync(path.dirname(walletPath), { recursive: true });
  const privateKey = generatePrivateKey();
  const account = privateKeyToAccount(privateKey);
  const payload: HotWalletFile = {
    address: account.address,
    privateKey,
    createdAt: new Date().toISOString(),
    note: 'Auto-generated hot wallet. Fund this address with gas + deposit tokens. Keep this file secret.',
  };
  fs.writeFileSync(walletPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(walletPath, 0o600);
  } catch {
    // Windows may ignore chmod
  }

  console.log('');
  console.log('══════════════════════════════════════════════════');
  console.log('  NEW HOT WALLET GENERATED (first run)');
  console.log(`  Address: ${account.address}`);
  console.log(`  Saved to: ${walletPath}`);
  console.log('  Fund this wallet on Robinhood (4663) and/or BSC (56).');
  console.log('  NEVER commit this file. Back it up securely.');
  console.log('══════════════════════════════════════════════════');
  console.log('');

  return {
    privateKey,
    address: account.address,
    source: 'generated',
    walletPath,
  };
}
