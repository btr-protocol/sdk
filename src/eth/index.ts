/**
 * Minimal Ethereum utilities
 * Depends on @noble/hashes for keccak256
 */

import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { isAddress } from './types';
import type { Address } from './types';

// Re-export @noble/hashes utilities for convenience
export { bytesToHex, hexToBytes };

// Input type for @noble/hashes functions (string is UTF-8, not hex)
export type Input = string | Uint8Array;

// Types
export type {
  Address,
  Hex,
  Hash,
  Eip1193Provider,
  TransactionRequest,
  AccessListEntry,
  TransactionReceipt,
  Log,
  TypedDataDomain,
  TypedData,
} from './types';

export {
  isAddress,
  zeroAddress,
  isZeroAddress,
  NATIVE_TOKEN,
} from './types';

/**
 * EIP-55 checksum casing for addresses.
 * Input may be any-case; output is checksummed mixed-case.
 */
export function checksumAddress(address: string): Address {
  const lower = address.toLowerCase();
  if (!isAddress(lower)) throw new Error('Invalid address');
  const hex = lower.slice(2);
  const hash = bytesToHex(keccak_256(new TextEncoder().encode(hex)));
  let out = '0x';
  for (let i = 0; i < hex.length; i++) {
    out += Number.parseInt(hash[i], 16) >= 8 ? hex[i].toUpperCase() : hex[i];
  }
  return out as Address;
}

// Chains
export type { ChainInfo } from './chains';
export {
  CHAINS,
  getChain,
  chainIconSlug,
  getChainIcon,
  getChainMonoIcon,
  getAllRpcs,
  getExplorerUrl,
  getExplorerTxUrl,
  getExplorerAddressUrl,
  getMulticall3,
} from './chains';

// Tokens
export type { TokenMetadata } from './tokens';
export {
  TOKENS,
  getTokenIcon,
  getTokenAddress,
  canonicalTokenSymbol,
  resolveTokenAlias,
  tokenMatchesSearch,
} from './tokens';

// ABI
export type { Abi, AbiEvent, AbiFunction } from './abi';
export {
  getSelector,
  encode,
  decode,
  encodeFn,
  decodeFn,
  encodeAbiParameters,
  decodeAbiParameters,
  getEventSignature,
  getFunctionSignature,
} from './abi';

// Token Standards
export { ERC20_ABI } from './erc20';

// Gas limit with the drift buffer (estimate × factor, capped)
export {
  type TxCall,
  type SendOpts,
  type SendResult,
  type SendStack,
  type Broadcast,
  broadcast,
  type BatchMode,
  type CapEntry,
  TxRevertedError,
  batchModeOf,
  canBundle,
  isBatchRefused,
  send,
  sendCallsParams,
  strandingNotice,
} from './send';
export { GAS_BUFFER_FACTOR, GAS_LIMIT_CAP, estimateCallGas, gasWithBuffer } from './gas';

// RPC
export {
  requestAccounts,
  getAccounts,
  getChainId,
  forgetChainId,
  getGasPrice,
  getBlockNumber,
  pendingNonce,
  getCode,
  ethCall,
  estimateGas,
  signMessage,
  signTypedData,
  switchChain,
  addChain,
  rpcErrorCode,
  rpcErrorData,
  isProviderDisconnected,
  waitForTransaction,
  onAccountsChanged,
  onChainChanged,
} from './rpc';

export type {
  AccessListOptions,
  PrefetchOptions,
  AccessListPlan,
  AccessListTx,
} from './accessList';
export {
  withAccessList,
  planAccessList,
  prefetchAccessList,
  routeKey,
  routeArgsOf,
  warmAccessList,
  dropAccessListPlan,
  parseAccessList,
  MAX_ACCESS_LIST_ADDRESSES,
  MAX_ACCESS_LIST_KEYS,
} from './accessList';

// Transport (resilient HTTP JSON-RPC: timeout/retry/failover/batch, typed errors)
export type { TransportOpts } from './transport';
export {
  httpTransport,
  RpcRevertError,
  RpcRateLimitError,
  RpcTimeoutError,
  RpcNetworkError,
} from './transport';

// Signature Verification
export { verifySignature } from './signature';

// Contract
export {
  Contract,
  ContractRevertError,
  decodeRevert,
  readContract,
} from './contract';

// Multicall
export type { Call } from './multicall';
export { MC3_ADDR, multicall, multicallStrict } from './multicall';
export type { RelayOpts } from './reader';
export { relayProvider } from './reader';

// Signing clients (bots / keepers)
export {
  createHttpProvider,
  privateKeyProvider,
  privateKeyToAddress,
} from './client';

// Wallets
export type {
  WalletInfo,
  AccountClass,
  WalletChain,
} from './wallets';
export {
  WALLETS,
  slug,
  walletId,
  resolveWallet,
  accountClass,
  wcLinks,
  browseLink,
  isMobile,
  isKnownWallet,
  getDownloadUrl,
  getName,
  detectLegacy,
  eip6963Providers,
  mergeWallets,
} from './wallets';

// ─────────────────────────────────────────────────────────────
// Re-export formatting and encoding utilities from utils
// ─────────────────────────────────────────────────────────────

export {
  formatUnits,
  parseUnits,
  toUnits,
} from '../utils/format.js';

export {
  toHex,
  concat,
  pad,
  numberToHex,
} from '../utils/encoding.js';

// ─────────────────────────────────────────────────────────────
// Keccak256 (using @noble/hashes)
// ─────────────────────────────────────────────────────────────

/**
 * Keccak-256 hash function (Ethereum's hash)
 * Accepts hex string or Uint8Array and returns hex string
 */
export function keccak256(data: `0x${string}` | Uint8Array): `0x${string}` {
  const bytes = typeof data === 'string' ? hexToBytes(data.slice(2)) : data;
  const hash = keccak_256(bytes);
  return `0x${bytesToHex(hash)}`;
}

/**
 * Keccak-256 for Input type (string or Uint8Array)
 * String input is treated as UTF-8, not hex
 */
export function keccak256Input(data: Input): `0x${string}` {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const hash = keccak_256(bytes);
  return `0x${bytesToHex(hash)}`;
}

// Independent quorum endpoints per chain (three distinct operators; the front's read quorum).
export { CHAIN_QUORUM_RPCS } from './rpcs.generated';
export { QUORUM, quorumProvider } from './quorum';
