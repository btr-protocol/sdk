/**
 * Pool Module - On-chain data fetching and transaction execution
 * Works in both frontend (with injected wallet) and backend (with private key)
 */

import { POOL_ABI } from '../abis/Pool.js';
import type {
  Assert,
  AssetFields,
  FieldsMatch,
  SwapQuoteFields,
} from '../abis/structs.generated.js';
import type { PoolState } from '../amm/aimm.js';
import { depositCallData, withdrawCallData } from '../calldata.js';
import { decodeFn, encodeFn } from '../eth/abi';
import { multicallStrict } from '../eth/multicall';
import { send } from '../eth/send';
import { type Address, type Eip1193Provider, type Hex, NATIVE_TOKEN } from '../eth/types';
import { MAX_CLOCK_SKEW_S } from '../utils/constants';
import { toAsset } from './asset.js';
import { type PoolGates, canonicalFlags } from './flags.js';
import { V14_GATE_DEPOSITS, V14_GATE_SWAPS } from './layout.v14.generated.js';

/** The v14 admin op ordinals (dex-evm e3472d0f); `OpType` stays the v12 mirror. */
export { OpTypeV14 } from './layout.v14.generated.js';
import { type PoolLayoutInfo, UnsupportedPoolLayout, readPoolLayout } from './storage.js';

// ─────────────────────────────────────────────────────────────
// Pool ABI (View Functions Only)
// ─────────────────────────────────────────────────────────────

export { POOL_ABI } from '../abis/Pool.js';

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

/** `IPool.Asset`, field-for-field as `getAsset` returns it (POOL_ABI is the SSoT; the layout twin
 *  is `POOL_STRUCTS.Asset` in ./storage). */
export interface Asset {
  reserves: bigint;
  liabilities: bigint;
  anchor: Address;
  minLiquidity: bigint;
  liquidityIndexWad: bigint;
  minDispersionPbps: number;
  /** Shared curve id (`readCurve`; the v5 blob sits at `curvePointer`). Never 0 on a listed leg:
   *  `PoolConfigLib.validateCurveAssign` refuses the assignment, so there is no curve-less quote. */
  curveId: number;
  minFeePbps: number;
  /** Scale: see `AimmProfile.vega`. */
  vegaBps: number;
  /** GEN-4 deposit cap: `m<<4|e` whole base tokens. 0 = legacy uncapped. */
  depositCapCode: number;
  decimals: number;
  deadSeedPow10: number;
  /** Halt/enable bits; 12..15 = the depeg code (`DEPEG_STEP_BPS` each). */
  flags: number;
  /** Per-leg ceiling on this leg's share of the pool claim book (bps of B). 0 = disabled (default). */
  maxLiabWeightBps: number;
  /** Oracle wiring: store lane 0..5 | INTERNAL 6 | UOA 7 (`decodeLegOracle`). */
  oracleBits: number;
  /** Coverage-law terms, raw (`decodeCovBits`); `getRiskConfig` reports them in bps. */
  covBits: number;
  /** The negative barrier's knee, raw (`decodeKneeBits`); read only behind `KNEE_BIT` in `flags`. */
  kneeBits: number;
}

/** Fails the typecheck if `Asset` and the ABI's struct stop agreeing on field names. */
export type _AssetMatchesAbi = Assert<FieldsMatch<Asset, AssetFields>>;

export { toAsset } from './asset.js';

export interface SwapQuote {
  amountOut: bigint;
  amountIn: bigint;
  spreadPbps: number;
  protoFee: bigint;
  lpFee: bigint;
  skewIn: number;
  skewOut: number;
  /** Path oracle mark, exact WAD (1e18), tokenOut per tokenIn. */
  markPrice: bigint;
  /** Path executable mid, exact WAD (1e18): the mark displaced by inventory skew, which is what the
   *  book quotes around. (exec - mid) is extractable value, (mid - mark) is the skew premium. */
  midPrice: bigint;
  /** Coverage toll withheld from the gross output before the fee, tokenOut units. */
  covToll: bigint;
  routeHops: Address[];
  hopAmounts: bigint[];
  /** Per-leg realised execution price, WAD, oriented anchor-per-child. Analytics only: the pool
   *  populates it on `getSwapQuote` and leaves it empty on the swap-exec path. */
  hopPrices: bigint[];
}

export interface PoolAsset {
  token: Address;
  symbol: string;
  name: string;
  decimals: number;
  /** Risk flags in the SDK's canonical v12 numbering (`canonicalFlags`; v14 folded with gates). */
  flags?: number;
  reserves: bigint;
  liabilities: bigint;
  coverage: bigint;
  /** `Pool.storageVersion()` detected from the chain. Same for every asset of the pool. */
  poolVersion?: number;
}

export interface PoolData {
  address: Address;
  name: string;
  assets: PoolAsset[];
  /** `Pool.storageVersion()` detected from the chain (5..9, 12, 14). Always set by `getPoolData`. */
  poolVersion: number;
}

// ─────────────────────────────────────────────────────────────
// Pool Data Fetching
// ─────────────────────────────────────────────────────────────

/** The pool-wide gates a v14 layout carries; `undefined` off v14 (`canonicalFlags` ignores it). */
function gatesOf(info: PoolLayoutInfo): PoolGates | undefined {
  return info.layout === 14
    ? {
        swapGated: (info.closedGates & V14_GATE_SWAPS) !== 0,
        depositGated: (info.closedGates & V14_GATE_DEPOSITS) !== 0,
      }
    : undefined;
}

/** Canonical (v12-numbered) flags for one ABI read; fails closed if the layout is not known. */
function foldFlags(info: PoolLayoutInfo, raw: number, pool: Address): number {
  const folded = canonicalFlags(raw, info.storageVersion, gatesOf(info));
  if (folded === undefined)
    throw new UnsupportedPoolLayout(pool, info.storageVersion, info.layoutTag);
  return folded;
}

/** How many times a read is retried when the pool's layout moves under it. */
const BOOKEND_ATTEMPTS = 3;

/**
 * Read data with the pool's layout checked on BOTH sides. A `storageVersion()`/tag flip between
 * the bookends means the data may have been produced under the other layout (a v12 word decoded as
 * v13, or the reverse), so the read is retried. The flip is one-way (12 -> 14), so equal bookends
 * prove the data and the layout agree. After {@link BOOKEND_ATTEMPTS} moving reads, fail closed.
 */
async function readBookended<T>(
  provider: Eip1193Provider,
  pool: Address,
  read: () => Promise<T>,
): Promise<{ info: PoolLayoutInfo; data: T }> {
  let seen: { before: PoolLayoutInfo; after: PoolLayoutInfo } | undefined;
  for (let attempt = 0; attempt < BOOKEND_ATTEMPTS; attempt++) {
    const before = await readPoolLayout(provider, pool);
    const data = await read();
    const after = await readPoolLayout(provider, pool);
    if (
      before.storageVersion === after.storageVersion &&
      before.layoutTag === after.layoutTag &&
      before.layout === after.layout
    )
      return { info: after, data };
    seen = { before, after };
  }
  const { before, after } = seen!;
  throw new UnsupportedPoolLayout(
    pool,
    after.storageVersion,
    after.layoutTag,
    `pool layout moved during the read at ${pool}: ${before.storageVersion}/${before.layoutTag} -> ` +
      `${after.storageVersion}/${after.layoutTag} (${BOOKEND_ATTEMPTS} attempts)`,
  );
}

/**
 * Fetch asset data from pool contract. On a v14 pool the ABI's `flags` are the v13 numbering and
 * the per-leg gates have moved pool-wide; the returned word is folded to the canonical v12
 * numbering (`canonicalFlags`) exactly as the v12 path served it. The layout is read before and
 * after the ABI call, so a flip mid-read cannot mis-fold a word produced under the other layout.
 */
export async function getAsset(
  provider: Eip1193Provider,
  poolAddress: Address,
  tokenAddress: Address,
): Promise<Asset> {
  const calldata = encodeFn({ abi: POOL_ABI, functionName: 'getAsset', args: [tokenAddress] });

  const { info, data: asset } = await readBookended(provider, poolAddress, async () => {
    const result = (await provider.request({
      method: 'eth_call',
      params: [{ to: poolAddress, data: calldata }, 'latest'],
    })) as Hex;
    return toAsset(decodeFn({ abi: POOL_ABI, functionName: 'getAsset', data: result }));
  });
  asset.flags = foldFlags(info, asset.flags, poolAddress);
  return asset;
}

/** `PoolState` carrying the `poolSolvencyWad` words the LP exit quotes need: `solvencyCWad` (the pool
 *  rate C, WAD), `solvencyOk` (the `ok` word) and `exitTollWad` (the toll word, the settlement toll
 *  only while `ok`), stamped with the read time in CHAIN time (`solvencyAtMs`; `sol.observedAtMs`,
 *  else {@link chainNowMs}). `cWad` absent = the claim rate falls back to the book model. */
export function withPoolSolvency<S extends PoolState>(
  state: S,
  sol: { ok: boolean; exitTollWad: bigint | null; observedAtMs?: number; cWad?: bigint | null },
): S {
  return {
    ...state,
    solvencyOk: sol.ok,
    solvencyCWad: sol.cWad ?? null,
    exitTollWad: sol.ok ? sol.exitTollWad : null,
    solvencyAtMs: sol.observedAtMs ?? chainNowMs(),
  };
}

/**
 * Fetch coverage ratio for an asset
 */
export async function getCoverageRatio(
  provider: Eip1193Provider,
  poolAddress: Address,
  tokenAddress: Address,
): Promise<bigint> {
  const calldata = encodeFn({
    abi: POOL_ABI,
    functionName: 'getCoverageRatio',
    args: [tokenAddress],
  });

  const result = (await provider.request({
    method: 'eth_call',
    params: [{ to: poolAddress, data: calldata }, 'latest'],
  })) as Hex;

  return decodeFn({ abi: POOL_ABI, functionName: 'getCoverageRatio', data: result });
}

export type { LiabLeg, SwapLiabilityQuote } from './liability.js';
export {
  WAD as WAD_F,
  DARK_EXIT_BAND_BPS,
  darkCapOk,
  type ExitMuTerm,
  type ExitRateCtx,
  exitCap,
  exitMuTerm,
  exitValue,
  legCoverage,
  liabilitySwapEnabled,
  minLpAmountOut,
  poolSolvency,
  sameAssetExitRate,
} from './liability.js';
export { quoteSwapLiabilityAsync, quoteSwapLiabilityCoreAsync } from './liabilityQuote.js';
export type { Head, LegLpValue, LegMark } from './lpValue.js';
export {
  LEGACY_LIQUIDITY_INDEX,
  legMarkUsd,
  lpUsdPerUnit,
  pinBlock,
  readHead,
  readLegLpValues,
  shareIndexWad,
} from './lpValue.js';
export type {
  Custody,
  HookSlot,
  LegV14,
  OracleConfig,
  PoolLayout,
  PoolLayoutInfo,
  RiskConfig,
} from './storage.js';
export {
  LAYOUT_TAG_V15,
  POOL_VERSION_V15,
  UnsupportedPoolLayout,
  idxOfRho,
  isV15Layout,
  readBumpState,
  readPoolGates,
  readPoolLayout,
  readPoolVersion,
  readLegV14,
} from './storage.js';
export type { ImpactParams } from './impactFloor.js';
export {
  C3_IMP_AL,
  IMPACT_MAX_KB,
  IMPACT_Q,
  IMPACT_SUB,
  decodeImpactOf,
  impactArmAge,
  impactBump,
  impactClsAge,
  impactDecayed,
  impactDisp,
  impactEdgeOut,
  impactPaidArm,
  impactParams,
  impactParamsWord,
  impactSize,
  floorAgeFrom,
  impactStep,
  staleThresholds,
  swapBumpAdj,
} from './impactFloor.js';
export type { BumpLeg, BumpState } from './tollBump.js';
export {
  bumpToll,
  decayOf,
  entryOf,
  kBpOf,
  kTrigOf,
  legBump,
  MAX_RATE,
  packBump,
  RATE,
  rateAt,
  tollOf,
  trips,
} from './tollBump.js';
export type { CovTerms, KneeTerms } from './cov.js';
export { decodeCovBits, decodeKneeBits, kappaBps } from './cov.js';
export type { HaltLift, HaltReason, LegFlagsV14, PoolGates, PoolSwapState } from './flags.js';
export {
  HALT_REASON,
  HALT_REASON_FLAG,
  POOL_HALT_V14,
  canSwap,
  canonicalFlags,
  haltLift,
  haltReasonsOf,
  haltSrc,
  legFlagsV14,
  seatLiftAt,
  v12FlagsOfV13,
} from './flags.js';
export type { LiabilitySwapped, RawLog, Swap14 } from './events.js';
export {
  LIABILITY_SWAPPED_TOPIC,
  SWAP14_TOPIC,
  decodeLiabilitySwapped,
  decodeSwap14,
  isSwap14,
} from './events.js';
export type {
  BlockRef,
  HaltRead,
  ImpactRead,
  LegMap,
  ResolvedSwap14,
  SwapGateRead,
} from './v14.js';
export {
  readHaltReasons,
  readImpactOf,
  readLegMap,
  readPoolAbi,
  readStorageVersion,
  readSwapGates,
  resolveSwap14,
} from './v14.js';
export {
  MARK_WORD_V4,
  MARK_WORD_WIRE2,
  POOL_STRUCTS,
  decodeCustody,
  decodeMarkWord,
  decodeLegOracle,
  decodeStoreWord,
  decodeP8Classes,
  laneFloat,
  MARK_STORE_V5,
  MARK_STORE_V10,
  markStoreOf,
  markStoreAbiOf,
  wireOf,
  p8ClassOf,
  p8StoreWord,
  p8TierSlot,
  POOL_STORAGE_V5,
  readMarks,
  HOOK_PRE_OUTFLOW,
  HOOK_FLAGS_MASK,
  mappingBase,
  curvePointer,
  decodeCurve,
  readCurve,
  readOracleConfig,
  readLegCov,
  assetStructOf,
  DEPEG_STEP_BPS,
  KNEE_BIT,
  getStorageAt,
  POOL_AREA_V10,
  POOL_STORAGE_V10,
  assetSlot,
  curveSlot,
  layoutOf,
  readClassHead,
  readCustody,
  recordSlot,
  readSwapGateMember,
} from './storage.js';

/**
 * Fetch LP balance for a user
 */
export async function getLPBalance(
  provider: Eip1193Provider,
  poolAddress: Address,
  userAddress: Address,
  tokenAddress: Address,
): Promise<bigint> {
  const calldata = encodeFn({
    abi: POOL_ABI,
    functionName: 'getLPBalance',
    args: [userAddress, tokenAddress],
  });

  const result = (await provider.request({
    method: 'eth_call',
    params: [{ to: poolAddress, data: calldata }, 'latest'],
  })) as Hex;

  return decodeFn({ abi: POOL_ABI, functionName: 'getLPBalance', data: result });
}

/**
 * Fetch swap quote
 */
export async function getSwapQuote(
  provider: Eip1193Provider,
  poolAddress: Address,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<SwapQuote> {
  const calldata = encodeFn({
    abi: POOL_ABI,
    functionName: 'getSwapQuote',
    args: [tokenIn, tokenOut, amountIn],
  });

  const result = (await provider.request({
    method: 'eth_call',
    params: [{ to: poolAddress, data: calldata }, 'latest'],
  })) as Hex;

  const q = decodeFn<SwapQuote>({ abi: POOL_ABI, functionName: 'getSwapQuote', data: result });
  // The decoder returns bigint for every int/uint; the uint16/int8 fields are typed number.
  return {
    ...q,
    spreadPbps: Number(q.spreadPbps),
    skewIn: Number(q.skewIn),
    skewOut: Number(q.skewOut),
  };
}

/**
 * Fetch complete pool data for multiple assets
 */
export async function getPoolData(
  provider: Eip1193Provider,
  poolAddress: Address,
  tokens: Array<{ address: Address; symbol: string; name: string }>,
  poolName: string,
): Promise<PoolData> {
  // One aggregate3 for all 2N reads. allowFailure=false, so a reverting leg reverts the whole
  // eth_call and throws, same contract as the per-token loop this replaced. The layout is read on
  // BOTH sides of the batch: if the pool flips mid-read the batch is retried, so a v12 word is
  // never folded as v13 (or the reverse).
  const { info, data: res } = await readBookended(provider, poolAddress, () =>
    multicallStrict<Asset | bigint>(
      provider,
      tokens.flatMap((t) => [
        { address: poolAddress, abi: POOL_ABI, functionName: 'getAsset', args: [t.address] },
        {
          address: poolAddress,
          abi: POOL_ABI,
          functionName: 'getCoverageRatio',
          args: [t.address],
        },
      ]),
    ),
  );

  // On v14 the ABI's flags are the v13 numbering and the per-leg gates are gone, so fold them to
  // the v12 numbering every consumer reads, with the pool-wide gates applied.
  const assets: PoolAsset[] = tokens.map((token, i) => {
    const asset = toAsset(res[i * 2]);
    const flags = foldFlags(info, asset.flags, poolAddress);
    return {
      token: token.address,
      symbol: token.symbol,
      name: token.name,
      decimals: asset.decimals,
      flags,
      reserves: asset.reserves,
      liabilities: asset.liabilities,
      coverage: res[i * 2 + 1] as bigint,
      poolVersion: info.storageVersion,
    };
  });

  return {
    address: poolAddress,
    name: poolName,
    assets,
    poolVersion: info.storageVersion,
  };
}

// ─────────────────────────────────────────────────────────────
// Transaction Functions
// ─────────────────────────────────────────────────────────────

export { NATIVE_TOKEN };
const isNative = (token: Address) => token.toLowerCase() === NATIVE_TOKEN.toLowerCase();
const txValue = (token: Address, amount: bigint): Hex =>
  isNative(token) ? `0x${amount.toString(16)}` : '0x0';
/** Default tx validity window (seconds) when no deadline is supplied. */
const DEFAULT_DEADLINE_S = 600;
/** Widest validity window a send may carry, explicit deadlines included: past it a signed swap is
 *  an option a searcher can hold. */
export const MAX_DEADLINE_S = 1_800;
/** Largest |chain time − device clock| {@link syncChainClock} accepts. A wider gap is a wrong
 *  device clock or a lying RPC; either way the deadline it would anchor is not known. */
export { MAX_CLOCK_SKEW_S };
/** Chain time minus this device's clock, seconds, from the last {@link syncChainClock}. */
let chainSkewS = 0;

const chainNowS = (): number => Math.floor(Date.now() / 1000) + chainSkewS;
/** Chain time in ms (the device clock plus the offset of the last {@link syncChainClock}). The clock
 *  for comparing against chain stamps such as `solvencyAtMs`. */
export const chainNowMs = (): number => Date.now() + chainSkewS * 1000;

/**
 * Anchor every deadline to CHAIN time: reads the latest block's timestamp through `provider`
 * (pass the wallet's, or an independent quorum: never the quote server's relay) and keeps its
 * offset from this device's clock. Refuses (throws) when the read fails, answers no timestamp,
 * or differs from the device clock by more than `maxSkewS`: an RPC that lies about time would
 * otherwise set the deadline, and a device hours off would hand out an hours-wide window. A
 * refused sync leaves the previous offset. Unsynced (a server on NTP) the device clock stands.
 */
export async function syncChainClock(
  provider: Eip1193Provider,
  maxSkewS: number = MAX_CLOCK_SKEW_S,
): Promise<void> {
  const block = (await provider.request({
    method: 'eth_getBlockByNumber',
    params: ['latest', false],
  })) as { timestamp?: unknown } | null;
  const ts = typeof block?.timestamp === 'string' ? Number(BigInt(block.timestamp)) : Number.NaN;
  if (!(Number.isSafeInteger(ts) && ts > 0)) throw new Error('chain clock: no block timestamp');
  const skew = ts - Math.floor(Date.now() / 1000);
  if (!(Math.abs(skew) <= maxSkewS)) {
    throw new Error(
      `chain clock: chain time is ${skew}s off this device (bound ${maxSkewS}s); fix the device clock or the RPC`,
    );
  }
  chainSkewS = skew;
}

/** Unix-seconds deadline `DEFAULT_DEADLINE_S` from now, on chain time once synced. */
export const defaultDeadline = (): bigint => BigInt(chainNowS() + DEFAULT_DEADLINE_S);

/** The deadline a send encodes: `deadline` or {@link defaultDeadline}. Throws when it is negative
 *  or more than {@link MAX_DEADLINE_S} past chain time. */
export function sendDeadline(deadline?: bigint): bigint {
  const d = deadline ?? defaultDeadline();
  if (d < 0n) throw new Error('deadline must be >= 0');
  if (d > BigInt(chainNowS() + MAX_DEADLINE_S)) {
    throw new Error(`deadline more than ${MAX_DEADLINE_S}s past chain time`);
  }
  return d;
}

interface SwapParams {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  minAmountOut: bigint;
  recipient: Address;
  /** Unix-seconds expiry; defaults to now + DEFAULT_DEADLINE_S. Capped at MAX_DEADLINE_S past chain time. */
  deadline?: bigint;
  /** Refuse to send unless the endpoint reports THIS chain. Optional: absent, no check. */
  expectedChainId?: number;
}

interface DepositParams {
  token: Address;
  amount: bigint;
  /** `Pool.depositMin` share floor. Required and positive: a plain `deposit` mints at any price. */
  minLpOut: bigint;
  /** Refuse to send unless the endpoint reports THIS chain. Optional: absent, no check. */
  expectedChainId?: number;
}

interface WithdrawParams {
  token: Address;
  lpAmount: bigint;
  minAmountOut: bigint;
  /** Unix-seconds expiry; defaults to now + DEFAULT_DEADLINE_S. Capped at MAX_DEADLINE_S past chain time. */
  deadline?: bigint;
  /** Refuse to send unless the endpoint reports THIS chain. Optional: absent, no check. */
  expectedChainId?: number;
}

/** A pool call through the SDK writer ({@link send}): chain bound when `expectedChainId` is set,
 *  gas limit = estimate x buffer from the connected account, fail closed, the pool's own custom
 *  error decoded. Returns the hash without waiting (the caller tracks the receipt). */
async function sendPoolCall(
  provider: Eip1193Provider,
  to: Address,
  data: Hex,
  value: bigint,
  expectedChainId?: number,
): Promise<Hex> {
  const [r] = await send(provider, [{ to, data, value }], {
    expectedChainId,
    abis: [POOL_ABI],
    label: 'pool',
    wait: false,
  });
  return r.hash;
}

/**
 * Execute a swap transaction
 * NB: Caller must approve tokenIn to poolAddress before calling
 */
export async function swap(
  provider: Eip1193Provider,
  poolAddress: Address,
  params: SwapParams,
): Promise<Hex> {
  const calldata = encodeFn({
    abi: POOL_ABI,
    functionName: 'swap_qe',
    args: [
      params.tokenIn,
      params.tokenOut,
      params.amountIn,
      params.minAmountOut,
      params.recipient,
      sendDeadline(params.deadline),
    ],
  });

  return sendPoolCall(
    provider,
    poolAddress,
    calldata,
    isNative(params.tokenIn) ? params.amountIn : 0n,
    params.expectedChainId,
  );
}

/**
 * Execute a deposit transaction
 * NB: Caller must approve token to poolAddress before calling
 */
export async function deposit(
  provider: Eip1193Provider,
  poolAddress: Address,
  params: DepositParams,
): Promise<Hex> {
  const calldata = depositCallData(params.token, params.amount, params.minLpOut);

  return sendPoolCall(
    provider,
    poolAddress,
    calldata,
    isNative(params.token) ? params.amount : 0n,
    params.expectedChainId,
  );
}

export {
  minLpOut,
  floorFromPreview,
  slippageBps,
  DEFAULT_SLIPPAGE_BPS,
  MAX_SLIPPAGE_BPS,
  MCP_MAX_SLIPPAGE_BPS,
  lossBps,
} from './slippage';

/**
 * `functionName(args)` on the pool as `from` would run it right now: an `eth_call` of the real
 * entrypoint, decoded. The chain's own answer for a send, every toll, rate and dead-share seed
 * included, so a floor checked against it cannot drift from a replica. Pass the WALLET's provider:
 * the point is an answer the quote service did not author.
 */
export async function simulatePoolCall<T>(
  provider: Eip1193Provider,
  poolAddress: Address,
  from: Address,
  functionName: string,
  args: readonly unknown[],
  value: Hex = '0x0',
): Promise<T> {
  const data = encodeFn({ abi: POOL_ABI, functionName, args });
  const result = (await provider.request({
    method: 'eth_call',
    params: [{ from, to: poolAddress, data, value }, 'latest'],
    fresh: true,
  })) as Hex;
  return decodeFn<T>({ abi: POOL_ABI, functionName, data: result });
}

/**
 * The shares `deposit(token, amount)` would mint for `from` right now ({@link simulatePoolCall}).
 * Needs `from`'s balance and allowance to the pool (the pull runs first): call it after the
 * approval has mined. Feed `minLpOut(shares, slippageBps)` to `depositMin`.
 */
export async function simulateDeposit(
  provider: Eip1193Provider,
  poolAddress: Address,
  from: Address,
  token: Address,
  amount: bigint,
): Promise<bigint> {
  const r = await simulatePoolCall<{ lpAmount: bigint }>(
    provider,
    poolAddress,
    from,
    'deposit',
    [token, amount],
    txValue(token, amount),
  );
  return r.lpAmount;
}

/**
 * Execute a withdraw transaction
 */
export async function withdraw(
  provider: Eip1193Provider,
  poolAddress: Address,
  params: WithdrawParams,
): Promise<Hex> {
  const calldata = withdrawCallData(
    params.token,
    params.lpAmount,
    params.minAmountOut,
    sendDeadline(params.deadline),
  );

  return sendPoolCall(provider, poolAddress, calldata, 0n, params.expectedChainId);
}

/** Same guard for the quote tuple; `routeHops`/`hopAmounts`/`hopPrices` are ABI fields too. */
export type _SwapQuoteMatchesAbi = Assert<FieldsMatch<SwapQuote, SwapQuoteFields>>;
