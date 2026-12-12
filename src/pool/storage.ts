/**
 * PoolStorage slot readers: Solana-style deterministic layout, no Solidity getters.
 *
 * SSoT: `IPool.PoolStorage` @ slot 0 (`Pool.sol`). The slot tables and in-struct packing come from
 * solc's own `storageLayout`; they are the only place either number appears, and every decoder
 * reads them. `POOL_STRUCTS.Asset` is the v2 pool's `Asset` layout (storage version 12),
 * `POOL_STRUCTS.AssetV5` the v1 fleet's (5..9): `assetStructOf(layout)` picks one.
 * `PoolStorage` slots are picked by `readPoolLayout` (`Pool.storageVersion()` plus, on v14, the
 * slot-5 `layoutTag`): v5
 * (`layout.v5.generated.ts`: no mark in the pool; the impl's `MarkStore`; storage versions 5..9) and
 * v10 (`layout.v10.generated.ts`, storage version 12: leg records and curves in the area behind
 * `legIndex` / `curveIndex`). Storage versions 2..4 are retired and throw. Dispatch is exact: a
 * version without tables throws. An ABI diff cannot see packing, so the generated files are pinned
 * by test/solidity-mirror.test.ts, and `src/pool/storage.test.ts` restates the numbers by hand.
 * Key = keccak256(abi.encode(key, mappingSlot)), same as Solidity 0.8.
 *
 * Off-chain ONLY. On-chain consumers (Flash / hooks) keep thin view fns they need.
 */

import { POOL_ABI } from '../abis/Pool.js';
import { BPS, MAX_SEGS, type QuarticCurve, type QuarticSeg } from '../amm/aimm.js';
import { decodeFn, encodeAbiParameters, encodeFn } from '../eth/abi.js';
import { bytesToHex, hexToBytes, keccak256 } from '../eth/index.js';
import { getBlockNumber, getCode } from '../eth/rpc.js';
import type { Address, Eip1193Provider, Hex } from '../eth/types.js';
import { KNEE_BIT, type PoolGates, canonicalFlags } from './flags.js';
import {
  LAYOUT_TAG_V14,
  POOL_VERSION_V14,
  PROFILE_MONAD,
  PROFILE_STANDARD,
  V14_CURVE_INDEX_LANES,
  V14_FLAGS,
  V14_GATE_DEPOSITS,
  V14_GATE_SWAPS,
  V14_KEY_ROOT_TEXT,
  V14_POOL,
  V14_SLOTS,
  V14_TOKEN_INDEX_LANES,
  v14ColdRec,
  v14LegBase,
} from './layout.v14.generated.js';
import {
  LAYOUT_TAG_V15,
  POOL_VERSION_V15,
  V15_IX_SLOTS,
  V15_KEY,
  V15_LANE_LO,
  V15_LEG_LO,
  V15_LEG_MAX,
  V15_POOL,
  V15_POOL_COLD,
  V15_P_MAX,
  V15_RHO,
  V15_SLOTS,
  V15_TOKEN_INDEX_LANES,
  v15HiColdRec,
  v15HiLegBase,
} from './layout.v15.generated.js';
import { STORAGE_V2, isLegacyLayout } from './storageVersion.js';
import type { BumpState } from './tollBump.js';
export { CLASS_ROWS_BIT, KNEE_BIT } from './flags.js';

/** EIP-7528 native sentinel + Solidity address(0): both map to PoolStorage.wnative. */
const NATIVE_SENTINEL = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

function isNativeKey(token: Address): boolean {
  const t = token.toLowerCase();
  return t === NATIVE_SENTINEL || t === ZERO_ADDR;
}

/**
 * Slot and packing tables mirroring solc.s own `storageLayout` numbers,
 * so a repack cannot silently desync them. Re-exported here because every decoder below reads them
 * and callers import them from this module.
 */
import { MARK_STORE_ABI } from '../abis/MarkStore.js';
import { MARK_STORE_ABI_V2 } from '../abis/MarkStore.v2.js';
import { HOOK_FLAGS_MASK, HOOK_PRE_OUTFLOW } from '../abis/solidity.generated.js';
import type { Assert, FieldsMatch, OracleConfigFields } from '../abis/structs.generated.js';
import { type CovTerms, type KneeTerms, decodeCovBits, decodeKneeBits } from './cov.js';
import { POOL_STRUCTS } from './layout.generated.js';
import { MARK_WORD_V4, MARK_WORD_WIRE2 } from './layout.v4.generated.js';
import { MARK_STORE_V5, POOL_STORAGE_V5 } from './layout.v5.generated.js';
import { MARK_STORE_V10, POOL_AREA_V10, POOL_STORAGE_V10 } from './layout.v10.generated.js';

export { POOL_STRUCTS } from './layout.generated.js';
export { MARK_WORD_V4, MARK_WORD_WIRE2 } from './layout.v4.generated.js';
export { MARK_STORE_V5, POOL_MAPPINGS_V5, POOL_STORAGE_V5 } from './layout.v5.generated.js';
export {
  MARK_STORE_V10,
  POOL_AREA_V10,
  POOL_MAPPINGS_V10,
  POOL_STORAGE_V10,
} from './layout.v10.generated.js';

/** `Pool.storageVersion()`. */
const STORAGE_VERSION_SELECTOR = '0x403ebd03';
/** How long a detected layout serves a read. `<= 10 s`: a v12 -> v14 upgrade at the SAME proxy is
 *  seen within this without a restart, and a user-facing read re-reads before refusing. */
const LAYOUT_TTL_MS = 10_000;

/** ERC-1967 implementation slot; a PoolProxy mirrors it at `IMPL_COPY` (slot 127, v14). */
const IMPL_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbcn;

export { LAYOUT_TAG_V15, POOL_VERSION_V15 } from './layout.v15.generated.js';

/** The storage layouts this SDK decodes. `14` is the v14 Design B layout; v15 (protocol v2.3) keeps
 *  its record words and is `14` here too, told apart by `storageVersion`/`layoutTag` 15
 *  ({@link isV15Layout}). */
export type PoolLayout = 5 | 10 | 14;

/** Detected layout of one pool. `layoutTag`, `closedGates` and `profile` are 0 off v14. v14 is
 *  identified by `storageVersion() == 14` AND the slot-5 `layoutTag == 14`, v15 by 15 AND 15; a
 *  version alone is never enough, and the EIP-1967 impl address is used only as a cross-check. */
export interface PoolLayoutInfo {
  storageVersion: number;
  layoutTag: number;
  layout: PoolLayout;
  /** POOL word `~openGates`: bit 0 = swaps closed (`GATE_SWAPS`), bit 1 = deposits closed. */
  closedGates: number;
  /** `CHAIN_PRICING`: 0 = Monad (KEY beside BOOK), 1 = Standard (KEY at `KEY_ROOT`). */
  profile: number;
}

/** A pool answered a `storageVersion()` / layout tag this SDK has no layout for. Never assumed
 *  latest or oldest: fail closed and loud. */
export class UnsupportedPoolLayout extends Error {
  readonly pool: Address;
  readonly storageVersion: number;
  readonly layoutTag: number;
  constructor(pool: Address, storageVersion: number, layoutTag: number, detail?: string) {
    super(
      detail ??
        `unsupported storageVersion ${storageVersion} at ${pool}: no layout for layoutTag ${layoutTag}`,
    );
    this.name = 'UnsupportedPoolLayout';
    this.pool = pool;
    this.storageVersion = storageVersion;
    this.layoutTag = layoutTag;
  }
}

interface LayoutEntry {
  info: Promise<PoolLayoutInfo>;
  at: number;
}
const layouts = new WeakMap<Eip1193Provider, Map<string, LayoutEntry>>();

/** A storage word that may come back as the empty `0x` (some nodes) as 0. */
const bigWord = (h: Hex): bigint => (h === '0x' || h === '0x0' ? 0n : BigInt(h));
const bitsOf = (w: bigint, off: number, width: number): bigint =>
  (w >> BigInt(off)) & ((1n << BigInt(width)) - 1n);

async function callStorageVersion(provider: Eip1193Provider, pool: Address): Promise<number> {
  const r = (await provider.request({
    method: 'eth_call',
    params: [{ to: pool, data: STORAGE_VERSION_SELECTOR }, 'latest'],
  })) as Hex;
  return Number(bigWord(r));
}

async function detectOnce(provider: Eip1193Provider, pool: Address): Promise<PoolLayoutInfo> {
  const storageVersion = await callStorageVersion(provider, pool);
  if (isLegacyLayout(storageVersion))
    return { storageVersion, layoutTag: 0, layout: 5, closedGates: 0, profile: 0 };
  if (storageVersion === STORAGE_V2)
    return { storageVersion, layoutTag: 0, layout: 10, closedGates: 0, profile: 0 };
  const v15 = storageVersion === POOL_VERSION_V15;
  if (storageVersion !== POOL_VERSION_V14 && !v15)
    throw new UnsupportedPoolLayout(pool, storageVersion, 0);
  // v14/v15: the slot-5 layout tag is the second, independent half of detection. Require both
  // (14/14 or 15/15: `MigrateV15Lib` writes tag 15 last). The POOL word, POOL_COLD (v15: profile
  // and curve version), the impl copy and the ERC-1967 slot are read at ONE block.
  const [poolWord, implCopy, implWord, coldWord] = await readSlots(provider, pool, [
    V14_SLOTS.POOL_HOT,
    V14_SLOTS.IMPL_COPY,
    IMPL_SLOT,
    V15_SLOTS.POOL_COLD,
  ]);
  const w = poolWord!;
  const box = (b: readonly [number, number]) => b;
  const layoutTag = Number(bitsOf(w, ...box(v15 ? V15_POOL.LAYOUT_TAG : V14_POOL.LAYOUT_TAG)));
  if (layoutTag !== (v15 ? LAYOUT_TAG_V15 : LAYOUT_TAG_V14))
    throw new UnsupportedPoolLayout(pool, storageVersion, layoutTag);
  const pc = v15 ? coldWord! : w;
  const profile = Number(bitsOf(pc, ...box(v15 ? V15_POOL_COLD.PROFILE : V14_POOL.PROFILE)));
  if (profile !== PROFILE_MONAD && profile !== PROFILE_STANDARD)
    throw new UnsupportedPoolLayout(
      pool,
      storageVersion,
      layoutTag,
      `unsupported v14 pricing profile ${profile} at ${pool}`,
    );
  // A nonzero curve-data contract version means the curves are not storage blobs; this SDK has no
  // reader for that form, so reading any leg would be a guess. Fail closed.
  const curveVer = Number(bitsOf(pc, ...box(v15 ? V15_POOL_COLD.CURVE_VER : V14_POOL.CURVE_VER)));
  if (curveVer !== 0)
    throw new UnsupportedPoolLayout(
      pool,
      storageVersion,
      layoutTag,
      `unsupported v14 curve data version ${curveVer} at ${pool}`,
    );
  // EIP-1967 impl is a cross-check only: a PoolProxy mirrors it at slot 127. Never the source.
  // v14 pools are proxies, so the copy must exist; a zero copy is not a readable v14 pool.
  const erc1967 = addressAt(`0x${implWord!.toString(16).padStart(64, '0')}`, 0);
  const copy = addressOf(implCopy!);
  if (copy === ZERO_ADDR)
    throw new UnsupportedPoolLayout(
      pool,
      storageVersion,
      layoutTag,
      `v14 pool ${pool} has no slot-127 impl copy`,
    );
  if (erc1967 !== ZERO_ADDR && erc1967.toLowerCase() !== copy.toLowerCase())
    throw new UnsupportedPoolLayout(
      pool,
      storageVersion,
      layoutTag,
      `impl mismatch at ${pool}: ERC-1967 ${erc1967} != slot-127 copy ${copy}`,
    );
  return {
    storageVersion,
    layoutTag,
    layout: 14,
    closedGates: Number(bitsOf(w, ...V14_POOL.CLOSED_GATES)),
    profile,
  };
}

/** One uncached detection, re-read once before refusing (a node can serve a torn upgrade). */
async function detectWithRetry(provider: Eip1193Provider, pool: Address): Promise<PoolLayoutInfo> {
  try {
    return await detectOnce(provider, pool);
  } catch (e) {
    if (e instanceof UnsupportedPoolLayout) return await detectOnce(provider, pool);
    throw e;
  }
}

function rememberLayout(
  provider: Eip1193Provider,
  pool: Address,
  info: Promise<PoolLayoutInfo>,
  at: number,
): void {
  const byPool = layouts.get(provider) ?? new Map<string, LayoutEntry>();
  layouts.set(provider, byPool);
  const entry = { info, at };
  byPool.set(pool.toLowerCase(), entry);
  info.catch(() => {
    if (byPool.get(pool.toLowerCase()) === entry) byPool.delete(pool.toLowerCase());
  });
}

/**
 * Detect `pool`'s layout fresh from the chain: `storageVersion()`; on 14 also the slot-5
 * `layoutTag` (both required), the POOL word's gates/profile/curve version, and the slot-127 impl
 * copy. UNCACHED on purpose: this is the entry read of every user-facing method, so a v12 -> v14
 * flip at the same proxy is seen on the very next call, never decoded through stale offsets. The
 * result also refreshes the cache the per-leg helpers use.
 *
 * Any unknown combination (0, 13, 15, version 14 with tag != 14, a bad profile, a nonzero curve
 * version, a missing/mismatched impl copy) throws {@link UnsupportedPoolLayout}: never assume
 * latest or oldest; an unknown version re-reads once before refusing.
 */
export async function readPoolLayout(
  provider: Eip1193Provider,
  pool: Address,
): Promise<PoolLayoutInfo> {
  const info = await detectWithRetry(provider, pool);
  rememberLayout(provider, pool, Promise.resolve(info), Date.now());
  return info;
}

/** The cached detection (<= 10 s) used by per-leg helpers inside one public read. */
async function readPoolLayoutCached(
  provider: Eip1193Provider,
  pool: Address,
): Promise<PoolLayoutInfo> {
  const byPool = layouts.get(provider) ?? new Map<string, LayoutEntry>();
  layouts.set(provider, byPool);
  const key = pool.toLowerCase();
  const hit = byPool.get(key);
  const now = Date.now();
  if (hit && now - hit.at < LAYOUT_TTL_MS) return hit.info;
  const info = detectWithRetry(provider, pool);
  rememberLayout(provider, pool, info, now);
  return info;
}

/** A v15 pool (protocol v2.3): impact floor + follow-on toll in C3, the push bump, legs and lanes
 *  64..127, ρ-encoded liquidity index. */
export const isV15Layout = (info: PoolLayoutInfo): boolean =>
  info.layout === 14 &&
  info.storageVersion === POOL_VERSION_V15 &&
  info.layoutTag === LAYOUT_TAG_V15;

/** The v15 toll-bump state (`TollBumpLib` inputs) at one block, or null on a pre-v15 pool (no
 *  bump: the v14 toll is the whole toll). Version read fresh from chain (`readPoolLayout`). */
export async function readBumpState(
  provider: Eip1193Provider,
  pool: Address,
): Promise<BumpState | null> {
  if (!isV15Layout(await readPoolLayout(provider, pool))) return null;
  const [at, lanes, entries, laneCls, lanesHi, laneClsHi] = await readSlots(provider, pool, [
    V15_SLOTS.BUMP_AT,
    V15_SLOTS.BUMP_LANES,
    V15_SLOTS.CLS_E,
    V14_SLOTS.LANE_CLS,
    V15_SLOTS.BUMP_LANES_HI,
    V15_SLOTS.LANE_CLS_HI,
  ]);
  return {
    at: at!,
    lanes: lanes!,
    entries: entries!,
    laneCls: laneCls!,
    lanesHi: lanesHi!,
    laneClsHi: laneClsHi!,
  };
}

/** `Pool.storageVersion()` alone (layout detection still requires the v14 tag). */
export async function readPoolVersion(provider: Eip1193Provider, pool: Address): Promise<number> {
  return (await readPoolLayout(provider, pool)).storageVersion;
}

/** A v14 pool's pool-wide gates. `swapGated` / `depositGated` are the v12 per-leg bit's new home:
 *  a closed gate is the POOL word's set bit. Throws on a non-v14 pool. */
export async function readPoolGates(provider: Eip1193Provider, pool: Address): Promise<PoolGates> {
  const info = await readPoolLayout(provider, pool);
  if (info.layout !== 14)
    throw new Error(`readPoolGates: pool ${pool} is layout ${info.layout}, not v14`);
  return {
    swapGated: (info.closedGates & V14_GATE_SWAPS) !== 0,
    depositGated: (info.closedGates & V14_GATE_DEPOSITS) !== 0,
  };
}

/** The layout family of a `Pool.storageVersion()`, as the back's core `PoolLayout::of` serves it
 *  (core/src/storage.rs): 5..=9 layout 5, 12 layout 10 (the v2 pool). Retired 2..4, 10, 11 and
 *  anything else throw, so a pool is never read through another layout's slots. v14 is deliberately
 *  NOT resolved here: a version alone cannot prove it (`readPoolLayout` requires the tag too). */
export function layoutOf(storageVersion: number): 5 | 10 {
  if (isLegacyLayout(storageVersion)) return 5;
  if (storageVersion === STORAGE_V2) return 10;
  throw new Error(`unsupported storageVersion ${storageVersion}: no storage layout for it`);
}

/** The P8 mark store wire a storage version runs: 5..9 = wire 2 (Arc, Monad v1), 12 = wire 3 (the
 *  v2 pool). Exact match; any other version throws, so a store is never read through the other
 *  wire's slots, clocks or id. */
export function wireOf(storageVersion: number): 2 | 3 {
  const layout = layoutOf(storageVersion);
  if (layout === 5) return 2;
  if (layout === 10) return 3;
  throw new Error(`Pool.storageVersion() ${storageVersion}: no P8 mark store`);
}

/** The store constants (`MS`, `AUTH`, ...) a storage version selects (`wireOf`). */
export function markStoreOf(storageVersion: number): typeof MARK_STORE_V5 | typeof MARK_STORE_V10 {
  return wireOf(storageVersion) === 2 ? MARK_STORE_V5 : MARK_STORE_V10;
}

/** The MarkStore ABI a storage version selects (`wireOf`). */
export const markStoreAbiOf = (storageVersion: number) =>
  wireOf(storageVersion) === 2 ? MARK_STORE_ABI_V2 : MARK_STORE_ABI;

/** The absolute slot table a layout version selects (exact match, `layoutOf`). */
export function poolStorageOf(
  storageVersion: number,
): typeof POOL_STORAGE_V5 | typeof POOL_STORAGE_V10 {
  return layoutOf(storageVersion) === 5 ? POOL_STORAGE_V5 : POOL_STORAGE_V10;
}

/**
 * Per-asset yield-hook flag bits, generated from dex `libraries/PoolConstantsLib.sol`. Pool
 * dispatches a hook CALL only when `HookSlot.target != 0` AND the matching bit is set;
 * `HOOK_FLAGS_MASK` = known bits, dex rejects unknown bits at adminSetAssetHook.
 */
export { HOOK_FLAGS_MASK, HOOK_PRE_OUTFLOW };

/** Decoded `IPool.HookSlot` (single packed storage word). */
export interface HookSlot {
  target: Address;
  flags: number;
  /** Unix seconds of the last `hookCreditYield` rate bucket; 0 until the leg is seeded. */
  lastCreditAt: number;
}

/** `PoolConstantsLib.MAX_FAMILY`: highest peg-family id and row key (0 = the leg's default row). */
export const MAX_FAMILY = 4;

/** A `classRisk` / `classHead.row` word (`ClassRiskLib.pack`): kappaCovBps 0..13 | minFeePbps
 *  14..27 (`PoolConstantsLib.CLASS_FEE_SHIFT`), bits 28..63 zero. */
export interface ClassRisk {
  kappaCovBps: number;
  minFeePbps: number;
}

export function decodeClassRisk(pack: bigint): ClassRisk {
  return {
    kappaCovBps: Number(pack & 0x3fffn),
    minFeePbps: Number((pack >> 14n) & 0x3fffn),
  };
}

/** `IPool.ClassHead` word: family = low byte, default row = next 64 bits, then (v10) `famRow`, the
 *  leg's row in its own family (0 below v10); v10 also packs `expAt u32 | expHw u88` above bit 136
 *  (not decoded here). `ClassRiskLib.rowAt` reads `famRow` for the leg's own
 *  family and `classRisk[leg][f]` for any other. */
export function decodeClassHead(word: bigint): { family: number; row: bigint; famRow: bigint } {
  const U64 = 0xffff_ffff_ffff_ffffn;
  return { family: Number(word & 0xffn), row: (word >> 8n) & U64, famRow: (word >> 72n) & U64 };
}

/** `IPool.RiskConfig`: 2×uint16. Still an ABI/memory type (`getAsset` returns both fields), but
 *  no longer a storage struct of its own: both fields live in `Asset` slot 2. */
export interface RiskConfig {
  flags: number;
  /** κ (bps): convex coverage-wall strength. 0 = off (volatiles). */
  kappaCovBps: number;
}

/** `IPool.OracleConfig` as a pool stores it, in `Asset` slot 2 (`oracleBits`). */
export interface OracleConfig {
  /** Store lane (< 64) carrying the leg's P and R tiers. */
  lane: number;
  /** 0 = EXTERNAL, 1 = INTERNAL (quote = 1.0 peg; the P mark gates depeg only). */
  mode: number;
  /** 0 = ANCHOR_UNIT, 1 = UNIT_OF_ACCOUNT (the pool divides by the base's own mark). */
  quoteUnit: number;
}

/** The `Asset` struct packing a layout reads: v10 (storage version 12) moved κ and the depeg band
 *  out of the struct (`covBits`, `flags` 12..15), so `oracleBits` sits at byte 27, not 29. */
export function assetStructOf(
  layout: 5 | 10,
): typeof POOL_STRUCTS.Asset | typeof POOL_STRUCTS.AssetV5 {
  return layout === 10 ? POOL_STRUCTS.Asset : POOL_STRUCTS.AssetV5;
}

/** `PoolConstantsLib.DEPEG_STEP_BPS`: a v10 leg's depeg band is `flags >> 12` codes of this. */
export const DEPEG_STEP_BPS = 250;

export type _OracleConfigMatchesAbi = Assert<FieldsMatch<OracleConfig, OracleConfigFields>>;

/** Mapping entry base slot: keccak256(abi.encode(key, mappingSlot)). */
export function mappingBase(key: Address, mappingSlot: bigint): bigint {
  const encoded = encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }],
    [key, mappingSlot],
  );
  return BigInt(keccak256(encoded));
}

/**
 * Resolve the storage mapping key for a token. Native (EIP-7528 / address(0)) is stored under
 * `PoolStorage.wnative`: same as Solidity deposit/swap paths that wrap before mapping lookup.
 */
async function resolveTokenStorageKey(
  provider: Eip1193Provider,
  pool: Address,
  token: Address,
): Promise<Address> {
  if (!isNativeKey(token)) return token;
  const word = await getStorageAt(provider, pool, POOL_STORAGE_V5.wnative);
  return addressAt(word, 0);
}

export async function getStorageAt(
  provider: Eip1193Provider,
  address: Address,
  slot: bigint,
  block = 'latest',
): Promise<Hex> {
  const slotHex = `0x${slot.toString(16).padStart(64, '0')}` as Hex;
  return (await provider.request({
    method: 'eth_getStorageAt',
    params: [address, slotHex, block],
  })) as Hex;
}

/** Read a uint16 packed at `offset` bytes into a 32-byte storage word (LSB-aligned). */
export function u16At(word: Hex, offset: number): number {
  const b = hexToBytes(word.slice(2));
  const i = 32 - offset - 2;
  return (b[i]! << 8) | b[i + 1]!;
}

export function u32At(word: Hex, offset: number): number {
  const b = hexToBytes(word.slice(2));
  const i = 32 - offset - 4;
  return ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0;
}

export function u8At(word: Hex, offset: number): number {
  const b = hexToBytes(word.slice(2));
  return b[32 - offset - 1]!;
}

export function i8At(word: Hex, offset: number): number {
  const u = u8At(word, offset);
  return u > 127 ? u - 256 : u;
}

export function addressAt(word: Hex, offset: number): Address {
  const b = hexToBytes(word.slice(2));
  const i = 32 - offset - 20;
  return `0x${bytesToHex(b.slice(i, i + 20))}` as Address;
}

/** `NUQuarticLib.Curve.segs` is a fixed uint256[28] block (m ≤ 14 → 2m live words). */
export const CURVE_SEG_SLOTS = 28;

/** Signed int64 packed at bit offset `shift` in a storage word. */
function i64AtBits(word: bigint, shift: number): bigint {
  const u = (word >> BigInt(shift)) & 0xffffffffffffffffn;
  return u >= 1n << 63n ? u - (1n << 64n) : u;
}

/** Solady SSTORE2's CREATE3 proxy init-code hash (`CREATE3_PROXY_INITCODE_HASH`). */
const CREATE3_PROXY_INITCODE_HASH = keccak256('0x67363d3d37363d34f03d5260086018f3');

/**
 * Layout v5: the account holding `pool`'s curve `curveId` (`NUQuarticLib.ptr`, the SSTORE2 CREATE3
 * address the pool deploys at salt `bytes32(uint256(curveId))`). Immutable once written.
 */
export function curvePointer(pool: Address, curveId: number): Address {
  const salt = curveId.toString(16).padStart(64, '0');
  const proxy = keccak256(
    `0xff${pool.slice(2).toLowerCase()}${salt}${CREATE3_PROXY_INITCODE_HASH.slice(2)}`,
  ).slice(26);
  return `0x${keccak256(`0xd694${proxy}01`).slice(26)}` as Address;
}

/** `recordOf`: `token`'s record slot off the 32 `legIndex` words (slots 83..114), `null` when
 *  unlisted. Linear probe from `uint160(token) % 32`, stopping at an empty entry. */
export function recordSlot(legIndex: readonly bigint[], token: Address): bigint | null {
  const t = BigInt(token);
  let h = Number(t & 31n);
  for (let n = 0; n < POOL_AREA_V10.LEG_INDEX_SLOTS; n++) {
    const e = legIndex[h] ?? 0n;
    if (e === 0n) return null;
    if ((e & ((1n << 160n) - 1n)) === t) return e >> 160n;
    h = (h + 1) & 31;
  }
  return null;
}

/** `curveAt`: curve `id`'s blob slot off the 8 `curveIndex` words (slots 115..122), `null` when not
 *  installed. Linear probe over the 64 u32 lanes from `id % 64`, stopping at an empty lane. */
export function curveSlot(curveIndex: readonly bigint[], id: number): bigint | null {
  let j = id & 63;
  for (let n = 0; n < POOL_AREA_V10.CURVE_INDEX_LANES; n++) {
    const e = ((curveIndex[j >> 3] ?? 0n) >> BigInt(32 * (j & 7))) & 0xffff_ffffn;
    if (e === 0n) return null;
    if ((e & 0xffffn) === BigInt(id)) return e >> 16n;
    j = (j + 1) & 63;
  }
  return null;
}

/** One block tag for a multi-word read, so the words are a single snapshot. A provider that does
 *  not implement `eth_blockNumber` (-32601) or a unit-test stub (TypeError) cannot pin: fall back
 *  to `latest` EXPLICITLY. Every other transport/RPC error surfaces (a silent fallback here would
 *  hide a degraded node behind an unpinned multi-word read). */
async function pinBlock(provider: Eip1193Provider): Promise<string> {
  try {
    return `0x${(await getBlockNumber(provider)).toString(16)}`;
  } catch (e) {
    const code = (e as { code?: number }).code;
    if (code === -32601 || e instanceof TypeError) return 'latest';
    throw e;
  }
}

/** `slots` at one pinned block, in parallel. */
async function readSlotsAt(
  provider: Eip1193Provider,
  pool: Address,
  slots: readonly bigint[],
  block: string,
): Promise<bigint[]> {
  const w = await Promise.all(slots.map((s) => getStorageAt(provider, pool, s, block)));
  return w.map(bigWord);
}

/** `slots` at one pinned block (`pinBlock`), in parallel. */
async function readSlots(
  provider: Eip1193Provider,
  pool: Address,
  slots: readonly bigint[],
): Promise<bigint[]> {
  return readSlotsAt(provider, pool, slots, await pinBlock(provider));
}

/** `n` consecutive pool words from `slot`, one block (`readSlots`). */
async function readWords(
  provider: Eip1193Provider,
  pool: Address,
  slot: bigint,
  n: number,
): Promise<bigint[]> {
  return readSlots(
    provider,
    pool,
    Array.from({ length: n }, (_, i) => slot + BigInt(i)),
  );
}

/** `LayoutV14Lib.KEY_ROOT = keccak256("btr.pool.v14.key") - 1` (Standard profile KEY slot). */
const V14_KEY_ROOT = BigInt(keccak256(new TextEncoder().encode(V14_KEY_ROOT_TEXT))) - 1n;

const M128 = (1n << 128n) - 1n;
const U72 = (1n << 72n) - 1n;

/** An address from a storage word's low 160 bits. */
const addressOf = (w: bigint): Address =>
  `0x${(w & ((1n << 160n) - 1n)).toString(16).padStart(40, '0')}` as Address;

/** `LayoutV14Lib.minLiqOf`: `m << 5 | e` → `m * 10^e` token units. */
export function minLiqOf(code: number): bigint {
  return BigInt(code >> 5) * 10n ** BigInt(code & 31);
}

/** `LayoutV14Lib.hwDec`: an exposure code `m u17 << 7 | e u7` → `m << e`, saturating at 2^88-1. */
export function hwDec(code: number): bigint {
  const m = BigInt(code >> 7);
  const e = BigInt(code & 127);
  if (m === 0n) return 0n;
  const v = m << e;
  return v > M88 ? M88 : v;
}
const M88 = (1n << 88n) - 1n;

/** v14 `TOKEN_INDEX` entry `j` (`id + 1`, u8 lanes): 0 = empty. */
function v14IndexEntry(words: readonly bigint[], j: number): number {
  return Number((words[j >> 5]! >> BigInt(8 * (j & 31))) & 0xffn);
}

/**
 * v14 leg id of `token`. Monad profile (`0`): probe `TOKEN_INDEX`, verifying each candidate against
 * the leg's TOKEN word (a stale entry naming another token is skipped), exactly as
 * `LayoutV14Lib.legOf` does. Standard profile (`1`): the id IS the KEY's `legId` field at
 * `keccak(token, KEY_ROOT)`, found only while `decimals != 0` (unlisted = zero KEY). `null` when
 * the token is unlisted.
 */
async function v14LegId(
  provider: Eip1193Provider,
  pool: Address,
  token: Address,
  info: PoolLayoutInfo,
): Promise<number | null> {
  const v15 = isV15Layout(info);
  if (info.profile === PROFILE_STANDARD) {
    const key = bigWord(await getStorageAt(provider, pool, mappingBase(token, V14_KEY_ROOT)));
    if (((key >> 16n) & 0x1fn) === 0n) return null; // decimals 0 = unlisted / delisted
    return legIdOfKey(key, v15);
  }
  if (v15) return v15LegId(provider, pool, token);
  const ix = await readWords(provider, pool, V14_SLOTS.TOKEN_INDEX, 4);
  const want = token.toLowerCase();
  let j = Number(BigInt(token) & 127n);
  for (let n = 0; n < V14_TOKEN_INDEX_LANES; n++) {
    const e = v14IndexEntry(ix, j);
    if (e === 0) return null;
    const id = e - 1;
    const base = v14LegBase(id);
    if (base === null) return null;
    const tok = await getStorageAt(provider, pool, base + 3n);
    if (addressAt(tok, 0).toLowerCase() === want) return id;
    j = (j + 1) & 127;
  }
  return null;
}

/** KEY leg id: u6 @21, plus the v15 hi bit @254 (ids 64..127). */
const legIdOfKey = (key: bigint, v15: boolean): number =>
  Number((key >> 21n) & 0x3fn) | (v15 ? Number((key >> BigInt(V15_KEY.LEG_ID_HI)) & 1n) << 6 : 0);

/** v15 Monad `LayoutV14Lib.legOf`: the 256-lane TOKEN_INDEX (words at `V15_IX_SLOTS`), probed
 *  from `token & 255` for at most `P_MAX` entries, each candidate verified against its TOKEN word. */
async function v15LegId(
  provider: Eip1193Provider,
  pool: Address,
  token: Address,
): Promise<number | null> {
  const ix = await readSlots(provider, pool, V15_IX_SLOTS);
  const want = token.toLowerCase();
  let j = Number(BigInt(token) & 255n);
  for (let n = 0; n < V15_P_MAX; n++) {
    const e = v14IndexEntry(ix, j);
    if (e === 0) return null;
    const base = legBaseOf(e - 1, true);
    if (base === null) return null;
    const tok = await getStorageAt(provider, pool, base + 3n);
    if (addressAt(tok, 0).toLowerCase() === want) return e - 1;
    j = (j + 1) % V15_TOKEN_INDEX_LANES;
  }
  return null;
}

/** `LayoutV14Lib.legBase(id)`: v14 ids 0..63; v15 adds 64..127 on the hi page. */
function legBaseOf(id: number, v15: boolean): bigint | null {
  if (v15 && id >= V15_LEG_LO && id < V15_LEG_MAX) return v15HiLegBase(id);
  return v14LegBase(id);
}
/** `LayoutV14Lib.coldRec(id)`, same ranges. */
function coldRecOf(id: number, v15: boolean): bigint | null {
  if (v15 && id >= V15_LEG_LO && id < V15_LEG_MAX) return v15HiColdRec(id);
  return v14ColdRec(id);
}

/** v15 `LayoutV14Lib.idxOf`: the liquidity index (WAD, floored) from the DYN ρ word at L `l`. */
export function idxOfRho(dyn: bigint, l: bigint): bigint {
  if ((dyn & V15_RHO.L0) !== 0n) return dyn & (V15_RHO.L0 - 1n);
  const q = l * (dyn & ((1n << 63n) - 1n));
  const e = (dyn >> 63n) & 0xffn;
  return e >= 128n ? q << (e - 128n) : q >> (128n - e);
}

/** A KEY word's oracle lane: oracleBits & 63, plus the v15 hi bit @253 (lanes 64..127). */
const laneOfKey = (key: bigint, v15: boolean): number =>
  Number((key >> 27n) & 63n) | (v15 ? Number((key >> BigInt(V15_KEY.LANE_HI)) & 1n) << 6 : 0);

/** One v14 leg's raw words: BOOK, DYN, KEY, TOKEN, cold C0/C1/C3. Never leaves this module. */
interface V14Words {
  id: number;
  book: bigint;
  dyn: bigint;
  key: bigint;
  tok: bigint;
  c0: bigint;
  c1: bigint;
  c3: bigint;
}

/** Read a v14 leg's words from its `legBase` (Monad profile) or `KEY_ROOT` (Standard). */
async function v14LegWords(
  provider: Eip1193Provider,
  pool: Address,
  token: Address,
  info: PoolLayoutInfo,
): Promise<V14Words | null> {
  const id = await v14LegId(provider, pool, token, info);
  if (id === null) return null;
  const v15 = isV15Layout(info);
  const base = legBaseOf(id, v15)!;
  const cold = coldRecOf(id, v15)!;
  const keySlot = info.profile === PROFILE_STANDARD ? mappingBase(token, V14_KEY_ROOT) : base + 2n;
  const [book, dyn, key, tok, c0, c1, c3] = await readSlots(provider, pool, [
    base,
    base + 1n,
    keySlot,
    base + 3n,
    cold,
    cold + 1n,
    cold + 3n,
  ]);
  return {
    id,
    book: book!,
    dyn: dyn!,
    key: key!,
    tok: tok!,
    c0: c0!,
    c1: c1!,
    c3: c3!,
  };
}

/** The v14 leg fields the v12 `getAsset` path exposes, plus `token` and the raw v13 `flags`. No leg
 *  id: tokens/symbols are the keys, the index is internal. `flags` is folded to the v12 numbering
 *  (`canonicalFlags`) so every consumer reads one numbering; `rawFlags` keeps the stored word. */
export interface LegV14 {
  token: Address;
  reserves: bigint;
  liabilities: bigint;
  anchor: Address;
  minLiquidity: bigint;
  liquidityIndexWad: bigint;
  minDispersionPbps: number;
  curveId: number;
  minFeePbps: number;
  vegaBps: number;
  depositCapCode: number;
  decimals: number;
  deadSeedPow10: number;
  flags: number;
  rawFlags: number;
  maxLiabWeightBps: number;
  oracleBits: number;
  covBits: number;
  kneeBits: number;
  /** Cold word C3: on v15 the impact floor state and params (`impactStep` input); on a v14 pool
   *  bits 88.. are cleared (A = 0: the floor and the swap bump are no-ops). */
  impactC3: bigint;
  /** Oracle lane (v15: 0..127, the KEY hi bit included; v14: oracleBits & 63). */
  lane: number;
}

function decodeV14Leg(w: V14Words, token: Address, info: PoolLayoutInfo): LegV14 {
  const rawFlags = Number(w.key & 0xffffn);
  const gates = {
    swapGated: (info.closedGates & V14_GATE_SWAPS) !== 0,
    depositGated: (info.closedGates & V14_GATE_DEPOSITS) !== 0,
  };
  return {
    token,
    reserves: w.book & M128,
    liabilities: w.book >> 128n,
    anchor: addressOf(w.c0),
    minLiquidity: minLiqOf(Number((w.dyn >> 128n) & 0xffffffn)),
    // v15 stores ρ, not idx: idx = ⌊L·ρ⌋ at the BOOK's L (`LayoutV14Lib.index`)
    liquidityIndexWad: isV15Layout(info) ? idxOfRho(w.dyn & U72, w.book >> 128n) : w.dyn & U72,
    minDispersionPbps: Number((w.key >> 67n) & 0xfffffn),
    curveId: Number((w.c0 >> 160n) & 0xffffn),
    minFeePbps: Number((w.key >> 35n) & 0xffffn),
    vegaBps: Number((w.key >> 51n) & 0xffffn),
    depositCapCode: Number((w.tok >> 232n) & 0xffffn),
    decimals: Number((w.key >> 16n) & 0x1fn),
    deadSeedPow10: Number((w.tok >> 248n) & 0xffn),
    flags: canonicalFlags(rawFlags, 14, gates)!,
    rawFlags,
    maxLiabWeightBps: Number(w.c3 & 0xffffn),
    oracleBits: Number((w.key >> 27n) & 0xffn),
    covBits: Number((w.key >> 87n) & 0xffffffffn),
    kneeBits: Number((w.key >> 119n) & 0xffffn),
    // a v14 pool has no impact floor: never read C3 bits it does not own as params
    impactC3: isV15Layout(info) ? w.c3 : w.c3 & ((1n << 88n) - 1n),
    lane: laneOfKey(w.key, isV15Layout(info)),
  };
}

/**
 * Read one v14 leg by token, decoded to the fields the v12/13 `getAsset` path exposes. The leg is
 * found by token through `TOKEN_INDEX` (the id never leaves this module). Throws on a non-v14 pool
 * and on an unlisted token: there is no leg record to read.
 */
export async function readLegV14(
  provider: Eip1193Provider,
  pool: Address,
  token: Address,
): Promise<LegV14> {
  const info = await readPoolLayout(provider, pool);
  if (info.layout !== 14)
    throw new Error(`readLegV14: pool ${pool} is layout ${info.layout}, not v14`);
  const key = await resolveTokenStorageKey(provider, pool, token);
  const w = await v14LegWords(provider, pool, key, info);
  if (!w) throw new Error(`readLegV14: token ${token} is not a listed leg of ${pool}`);
  return decodeV14Leg(w, key, info);
}

/**
 * The base slot of `token`'s `Asset` (its record): v14 the `legBase` found through `TOKEN_INDEX`;
 * v10 through `legIndex`, falling back to the `unlisted` mapping entry (slot 4) as `assetOf` does;
 * v5..9 the `assets` mapping entry (slot 4). `Custody` sits at +3 and `ClassHead` at +4 on v10.
 * `key` = the resolved storage key.
 */
export async function assetSlot(
  provider: Eip1193Provider,
  pool: Address,
  key: Address,
): Promise<bigint> {
  const info = await readPoolLayoutCached(provider, pool);
  if (info.layout === 14) {
    const id = await v14LegId(provider, pool, key, info);
    if (id === null) throw new Error(`v14: token ${key} is not a listed leg of ${pool}`);
    return legBaseOf(id, isV15Layout(info))!;
  }
  if (info.layout === 10) {
    const ix = await readWords(provider, pool, POOL_STORAGE_V10.legIndex, 32);
    return recordSlot(ix, key) ?? mappingBase(key, POOL_STORAGE_V10.unlisted);
  }
  return mappingBase(key, POOL_STORAGE_V5.assets);
}

/** A leg's `ClassHead`: v14 the TOKEN word's `family`/`defaultRow` (`famRow` dropped); v10 record +5;
 *  v9 `classHead` mapping 16; zero below 9. */
export async function readClassHead(
  provider: Eip1193Provider,
  pool: Address,
  token: Address,
): Promise<{ family: number; row: bigint; famRow: bigint }> {
  const [info, key] = await Promise.all([
    readPoolLayout(provider, pool),
    resolveTokenStorageKey(provider, pool, token),
  ]);
  if (info.layout === 14) {
    const w = await v14LegWords(provider, pool, key, info);
    if (!w) throw new Error(`readClassHead: token ${token} is not a listed leg of ${pool}`);
    return {
      family: Number((w.tok >> 160n) & 0xffn),
      row: (w.tok >> 168n) & 0xffffffffn,
      famRow: 0n,
    };
  }
  const at =
    info.layout === 10
      ? (await assetSlot(provider, pool, key)) + POOL_AREA_V10.RECORD_CLASS_HEAD
      : mappingBase(key, POOL_STORAGE_V5.classHead);
  return decodeClassHead(BigInt(await getStorageAt(provider, pool, at)));
}

/** A leg's `Custody`: v14 `treasuryShares` from cold C1 and `invested` from DYN; v10 record +4;
 *  v5..9 the `custody` mapping (slot 7). */
export async function readCustody(
  provider: Eip1193Provider,
  pool: Address,
  token: Address,
): Promise<Custody> {
  const [info, key] = await Promise.all([
    readPoolLayout(provider, pool),
    resolveTokenStorageKey(provider, pool, token),
  ]);
  if (info.layout === 14) {
    const w = await v14LegWords(provider, pool, key, info);
    if (!w) throw new Error(`readCustody: token ${token} is not a listed leg of ${pool}`);
    return { treasuryShares: w.c1 & M128, invested: w.dyn >> 152n };
  }
  const at =
    info.layout === 10
      ? (await assetSlot(provider, pool, key)) + POOL_AREA_V10.RECORD_CUSTODY
      : mappingBase(key, POOL_STORAGE_V5.custody);
  return decodeCustody(await getStorageAt(provider, pool, at));
}

/**
 * Read + decode a shared curve: on v10 the pool's own words at `curveSlot` (the 8 `curveIndex` words,
 * then header + up to 2·14 segment words in one round-trip), on v5..9 the SSTORE2 blob at
 * `curvePointer` (one `eth_getCode`: a STOP byte, then header + 2 words per segment). Returns null
 * when the curve is not installed (header 0 / no code).
 * Curve type/eval: `QuarticCurve` + `evalQ`/`areaQ` in `@sdk/amm`.
 */
export async function readCurve(
  provider: Eip1193Provider,
  pool: Address,
  curveId: number,
): Promise<QuarticCurve | null> {
  const info = await readPoolLayout(provider, pool);
  if (info.layout === 14) {
    // Page-3 curve index (8 words x 8 u32 lanes): `curveId u16 | slot u16 << 16`. Every curve,
    // hot or cold, is in this table (`MigrateV14Lib._write` sets a lane for each).
    const block = await pinBlock(provider);
    const ix = await readSlotsAt(
      provider,
      pool,
      Array.from({ length: 8 }, (_, i) => V14_SLOTS.CURVE_INDEX + BigInt(i)),
      block,
    );
    for (let j = 0; j < V14_CURVE_INDEX_LANES; j++) {
      const e = (ix[j >> 3]! >> BigInt(32 * (j & 7))) & 0xffffffffn;
      if ((e & 0xffffn) !== BigInt(curveId)) continue;
      const at = e >> 16n;
      if (at === 0n) return null;
      // Header and segment words at the SAME block: `m` decides how many words the blob has.
      const header = bigWord(await getStorageAt(provider, pool, at, block));
      const m = Number(header & 0xffn);
      if (m === 0) return null;
      return decodeCurve(
        await readSlotsAt(
          provider,
          pool,
          Array.from({ length: 1 + 2 * m }, (_, i) => at + BigInt(i)),
          block,
        ),
      );
    }
    return null;
  }
  if (info.layout === 10) {
    const ix = await readWords(provider, pool, POOL_STORAGE_V10.curveIndex, 8);
    const at = curveSlot(ix, curveId);
    return at === null
      ? null
      : decodeCurve(await readWords(provider, pool, at, 1 + CURVE_SEG_SLOTS));
  }
  const code = (await getCode(provider, curvePointer(pool, curveId))).slice(4); // 0x + STOP
  const words = Array.from({ length: code.length >> 6 }, (_, i) =>
    BigInt(`0x${code.slice(64 * i, 64 * i + 64)}`),
  );
  return decodeCurve(words);
}

/** Header word + segment words → curve; null unless the words hold a curve the chain could have
 *  written (NUQuarticLib: 1 <= m <= MAX_SEGS, interior boundaries strictly increasing inside
 *  (0, BPS), dispRef > 0, 1 + 2m words). Served words are data: a malformed set reads as not installed. */
export function decodeCurve(words: bigint[]): QuarticCurve | null {
  const header = words[0] ?? 0n;
  if (header <= 0n) return null;
  const m = Number(header & 0xffn);
  if (m === 0 || m > MAX_SEGS || words.length < 1 + 2 * m) return null;
  // The directory holds the m-1 INTERIOR boundaries only; the last right edge is the BPS constant,
  // never stored. Those freed bits carry the median at 216, so reading m entries here both loses
  // b_m and mis-reads the median as one.
  const boundaries: number[] = [];
  for (let j = 1; j < m; j++) {
    boundaries.push(Number((header >> BigInt(8 + 16 * (j - 1))) & 0xffffn));
  }
  boundaries.push(BPS);
  if (boundaries.some((b, j) => b <= (j === 0 ? 0 : (boundaries[j - 1] ?? 0)))) return null;
  const dispRef = Number((header >> 232n) & 0xffffn);
  if (dispRef === 0) return null; // NUQuarticLib.pack reverts on a zero dispRef
  const flags = Number((header >> 248n) & 0xffn);
  const segs: QuarticSeg[] = [];
  for (let i = 0; i < m; i++) {
    const a = words[1 + 2 * i];
    const b = words[2 + 2 * i];
    const sRaw = (b >> 64n) & ((1n << 128n) - 1n);
    segs.push({
      c0: i64AtBits(a, 0),
      c1: i64AtBits(a, 64),
      c2: i64AtBits(a, 128),
      c3: i64AtBits(a, 192),
      c4: i64AtBits(b, 0),
      S: sRaw >= 1n << 127n ? sRaw - (1n << 128n) : sRaw,
    });
  }
  return { m, boundaries, dispRef, flags, segs };
}

/** A leg's oracle config. v14: `oracleBits` in the KEY word, the depeg code in `flags` 9..12;
 *  v5..12: off the `Asset` slot-2 word through the layout's struct packing. */
export async function readOracleConfig(
  provider: Eip1193Provider,
  pool: Address,
  token: Address,
): Promise<OracleConfig> {
  const [info, key] = await Promise.all([
    readPoolLayout(provider, pool),
    resolveTokenStorageKey(provider, pool, token),
  ]);
  if (info.layout === 14) {
    const w = await v14LegWords(provider, pool, key, info);
    if (!w) throw new Error(`readOracleConfig: token ${token} is not a listed leg of ${pool}`);
    const b = Number((w.key >> 27n) & 0xffn);
    return {
      lane: laneOfKey(w.key, isV15Layout(info)),
      mode: b & 64 ? 1 : 0,
      quoteUnit: b & 128 ? 1 : 0,
    };
  }
  const leg = decodeLegOracle(
    await getStorageAt(provider, pool, (await assetSlot(provider, pool, key)) + 2n),
    info.layout,
  );
  return { lane: leg.lane, mode: leg.internal ? 1 : 0, quoteUnit: leg.uoa ? 1 : 0 };
}

/** A leg's coverage law: v14 `covBits`/`kneeBits` in the KEY word, the knee gated on v14 `KNEE_BIT`
 *  (bit 8); v12 `covBits` (slot 2) and `kneeBits` (slot 3), gated on the v12 `KNEE_BIT` (bit 1).
 *  `flags` is the canonical (v12-numbered) word. Throws on a v1 pool: its κ is the `kappaCovBps`
 *  struct field and it has no law terms. */
export async function readLegCov(
  provider: Eip1193Provider,
  pool: Address,
  token: Address,
): Promise<CovTerms & KneeTerms & { flags: number }> {
  const [info, key] = await Promise.all([
    readPoolLayout(provider, pool),
    resolveTokenStorageKey(provider, pool, token),
  ]);
  if (info.layout === 14) {
    const w = await v14LegWords(provider, pool, key, info);
    if (!w) throw new Error(`readLegCov: token ${token} is not a listed leg of ${pool}`);
    const rawFlags = Number(w.key & 0xffffn);
    const gates = {
      swapGated: (info.closedGates & V14_GATE_SWAPS) !== 0,
      depositGated: (info.closedGates & V14_GATE_DEPOSITS) !== 0,
    };
    const knee =
      rawFlags & V14_FLAGS.KNEE_BIT
        ? decodeKneeBits(Number((w.key >> 119n) & 0xffffn))
        : decodeKneeBits(0);
    return {
      ...decodeCovBits(Number((w.key >> 87n) & 0xffffffffn)),
      ...knee,
      flags: canonicalFlags(rawFlags, 14, gates)!,
    };
  }
  if (info.layout !== 10) throw new Error(`readLegCov: layout ${info.layout} has no covBits`);
  const base = await assetSlot(provider, pool, key);
  const f = POOL_STRUCTS.Asset;
  const [slot2, slot3] = await Promise.all([
    getStorageAt(provider, pool, base + BigInt(f.covBits[0])),
    getStorageAt(provider, pool, base + BigInt(f.kneeBits[0])),
  ]);
  const flags = u16At(slot2, f.flags[1]);
  const knee = flags & KNEE_BIT ? decodeKneeBits(u16At(slot3, f.kneeBits[1])) : decodeKneeBits(0);
  return { ...decodeCovBits(u32At(slot2, f.covBits[1])), ...knee, flags };
}

/** Is `caller` the `msg.sender` a gated leg admits? `Pool.inSwapGate(caller)` is the contract's own
 *  answer (`PoolIOLib.requireSwapGate`), so no table layout is mirrored here. A pool without the
 *  function (older pools gate on the `AccessControl.perms` lane) reverts empty or returns nothing: `null`,
 *  and the caller reads `perms` as before. Any other failure (transport, rate limit) rejects: unread. */
export async function readSwapGateMember(
  provider: Eip1193Provider,
  pool: Address,
  caller: Address,
): Promise<boolean | null> {
  let r: Hex;
  try {
    r = (await provider.request({
      method: 'eth_call',
      params: [
        {
          to: pool,
          data: encodeFn({ abi: POOL_ABI, functionName: 'inSwapGate', args: [caller] }),
        },
        'latest',
      ],
    })) as Hex;
  } catch (e) {
    // Only "function absent" (an empty-data revert) is null; a revert carrying data is a real error: unread.
    const x = e as { code?: number; message?: string; data?: unknown };
    const empty = x.data === undefined || x.data === null || x.data === '' || x.data === '0x';
    if (empty && /^execution reverted\s*$/i.test(x.message ?? '')) return null;
    throw e;
  }
  if (!r || r === '0x') return null;
  return decodeFn<boolean>({ abi: POOL_ABI, functionName: 'inSwapGate', data: r });
}

/** `PoolStorage.lastGoodCWad9`: the uint40 in slot 0, 1e-9 WAD: the degraded same-asset exit cap
 *  (`exitCap`), WAD; 0 until an LP entrypoint has observed a rate. v5 packs it at byte 27 (bit 216,
 *  after `flashFeePbps` and `solvencyArmed`); v10 at byte 24 (bit 192, `PoolSolvencyLib.stampC`),
 *  as core `decode_pool_slot0` / `decode_pool_slot0_v10` read it. */
export async function readSolvencyState(
  provider: Eip1193Provider,
  pool: Address,
): Promise<{ lastGoodCWad: bigint }> {
  const info = await readPoolLayout(provider, pool);
  if (info.layout === 14) {
    // v14 merged lastGoodC into the POOL word (slot 5) at bit 168, u40 in 1e-9 WAD.
    const w = bigWord(await getStorageAt(provider, pool, V14_SLOTS.POOL_HOT));
    return { lastGoodCWad: ((w >> 168n) & ((1n << 40n) - 1n)) * 10n ** 9n };
  }
  const table = info.layout === 5 ? POOL_STORAGE_V5 : POOL_STORAGE_V10;
  const slot0 = BigInt(await getStorageAt(provider, pool, table.lastGoodCWad9));
  const shift = info.layout === 5 ? 216n : 192n;
  return { lastGoodCWad: ((slot0 >> shift) & ((1n << 40n) - 1n)) * 10n ** 9n };
}

const U128 = (1n << 128n) - 1n;
const field = (w: bigint, shift: number, width: number) =>
  Number((w >> BigInt(shift)) & ((1n << BigInt(width)) - 1n));

/** Decoded `IPool.Custody`: one word per leg at `custody` (slot 7). Storage version >= 6 meaning;
 *  on v5 pools the low half is the escrowed `protocolFees` (token units) instead. */
export interface Custody {
  /** Pending treasury LP shares, priced by `liquidityIndexWad`, not yet minted. Includes a
   *  permanent seed share once the leg has taken a deposit: claimable = max(treasuryShares - 1, 0). */
  treasuryShares: bigint;
  /** Tranche out on the leg's hook; `Asset.reserves = R_liq + invested`. */
  invested: bigint;
}

export function decodeCustody(word: Hex): Custody {
  const w = BigInt(word);
  return { treasuryShares: w & U128, invested: w >> 128n };
}

/** One feed of a mark word, exactly as the pool prices it, with the config mirror. The pool gates
 *  `now - obs` against `ttlSecs`. */
interface MarkWord {
  mark1e18: bigint;
  obs: number;
  sigmaPbps: number;
  confidenceBps: number;
  ttlSecs: number;
  maxDevBps: number;
  halted: boolean;
  /** `OracleConfig.mode == INTERNAL`: the leg quotes the 1.0 peg; this feed is its breaker. */
  internal: boolean;
  /** `OracleConfig.quoteUnit == UOA`: the mark is divided by the base mark. */
  uoa: boolean;
  /** 0 = band disarmed, and word 1 is then 0. */
  refBandBps: number;
}

/** A V5 lane float (`mant u25 | exp7 u7 << 25`) as a 1e18 mark. */
export function laneFloat(f: number): bigint {
  const mant = BigInt(f & 0x1ffffff);
  const e = BigInt((f >>> 25) & 0x7f);
  return e >= 16n ? mant << (e - 16n) : mant >> (16n - e);
}

/** A leg / store word as its feeds. Wire 3 (`MARK_WORD_V4`, dex-evm 1bfe04ed, core
 *  `decode_mark_word`): one feed, the depeg band at `DEPEG_SHIFT` in `DEPEG_STEP_BPS` codes, `ref`
 *  null. Wire 2 (`MARK_WORD_WIRE2`, the v1 fleet): the mirror rides on `primary`; `ref` carries no
 *  σ nor maxDev (the pool never reads them) and is all 0 while the band is disarmed. */
export function decodeMarkWord(
  word: Hex,
  wire: 2 | 3 = 3,
): { primary: MarkWord; ref: MarkWord | null } {
  const w = BigInt(word);
  if (wire === 3) {
    const m = MARK_WORD_V4;
    return {
      primary: {
        mark1e18: laneFloat(field(w, 0, 32)),
        obs: field(w, m.OBS_SHIFT, 32),
        sigmaPbps: field(w, m.SIGMA_SHIFT, 27),
        confidenceBps: field(w, m.CONF_SHIFT, 16),
        ttlSecs: field(w, m.TTL_SHIFT, 16),
        maxDevBps: field(w, m.MAX_DEV_SHIFT, 11),
        halted: field(w, m.HALT_SHIFT, 1) === 1,
        internal: field(w, m.INTERNAL_SHIFT, 1) === 1,
        uoa: field(w, m.UOA_SHIFT, 1) === 1,
        refBandBps: field(w, m.DEPEG_SHIFT, 4) * DEPEG_STEP_BPS,
      },
      ref: null,
    };
  }
  const m = MARK_WORD_WIRE2;
  return {
    primary: {
      mark1e18: laneFloat(field(w, 0, 32)),
      obs: field(w, m.OBS_SHIFT, 32),
      sigmaPbps: field(w, m.SIGMA_SHIFT, 27),
      confidenceBps: field(w, m.CONF_SHIFT, 16),
      ttlSecs: field(w, m.TTL_SHIFT, 16),
      maxDevBps: field(w, m.MAX_DEV_SHIFT, 11),
      halted: field(w, m.HALT_SHIFT, 1) === 1,
      internal: field(w, m.INTERNAL_SHIFT, 1) === 1,
      uoa: field(w, m.UOA_SHIFT, 1) === 1,
      refBandBps: field(w, m.REF_BAND_SHIFT, 16),
    },
    ref: {
      mark1e18: laneFloat(field(w, m.REF_SHIFT, 32)),
      obs: field(w, m.REF_OBS_SHIFT, 32),
      sigmaPbps: 0,
      confidenceBps: field(w, m.REF_CONF_SHIFT, 16),
      ttlSecs: field(w, m.REF_TTL_SHIFT, 16),
      maxDevBps: 0,
      halted: field(w, m.REF_HALT_SHIFT, 1) === 1,
      internal: false,
      uoa: false,
      refBandBps: 0,
    },
  };
}

/** A leg's oracle wiring off its `Asset` slot-2 word, through the layout's struct packing
 *  (`assetStructOf`). `refBandBps` is the depeg band in bps: the v5 struct field's low 12 bits, or
 *  on v10 the `flags` 12..15 code times `DEPEG_STEP_BPS` (`MarkWordLib.depegBps`). */
export function decodeLegOracle(
  slot2: Hex,
  layout: 5 | 10,
): {
  lane: number;
  internal: boolean;
  uoa: boolean;
  refBandBps: number;
} {
  const f = assetStructOf(layout);
  const b = u8At(slot2, f.oracleBits[1]);
  const refBandBps =
    layout === 10
      ? (u16At(slot2, f.flags[1]) >>> 12) * DEPEG_STEP_BPS
      : u16At(slot2, POOL_STRUCTS.AssetV5.refBandBps[1]) & 0xfff; // 12..15 = depeg code
  return {
    lane: b & MARK_STORE_V10.LANE_MASK,
    internal: (b & MARK_STORE_V10.INTERNAL_BIT) !== 0,
    uoa: (b & MARK_STORE_V10.UOA_BIT) !== 0,
    refBandBps,
  };
}

/** A store word as a pool prices it for one leg: σ floored at the lane's minSigma, the leg's own
 *  config in the mirror fields (`MarkWordLib.compose`; core `decode_store_word`). */
export function decodeStoreWord(
  word: Hex,
  leg: { internal: boolean; uoa: boolean; refBandBps: number },
  wire: 2 | 3 = 3,
): { primary: MarkWord; ref: MarkWord | null } {
  const out = decodeMarkWord(word, wire);
  const floor = Number(BigInt(word) >> BigInt(MARK_STORE_V10.MIN_SIGMA_SHIFT));
  out.primary.sigmaPbps = Math.max(out.primary.sigmaPbps, floor);
  out.primary.internal = leg.internal;
  out.primary.uoa = leg.uoa;
  out.primary.refBandBps = leg.refBandBps;
  return out;
}

/** ERC-1967 impl slot (defined with the layout detection above). */

/** `MarkP8Lib.CONF_LO`/`CONF_HI` unpacked: bps of P8 conf codes 32..60. */
export const P8_CONF_TABLE = [
  36, 40, 45, 50, 56, 63, 71, 80, 90, 100, 112, 125, 140, 160, 180, 200, 225, 250, 280, 320, 360,
  400, 450, 500, 560, 640, 720, 850, 1000,
] as const;

/** `MarkStoreP8.classes()`: laneCls (3 bits per lane) | classes 1..5 | 6..7 (47 bits each: ttl u12 |
 *  maxDev u11 at 12 | minSigma u24 at 23). */
export type P8Classes = { laneCls: bigint; clsA: bigint; clsB: bigint };

const CLASSES_SELECTOR = '0x31e77853';
const P8_STORE_ID = {
  2: keccak256(new TextEncoder().encode('btr.markstore.p8')),
  3: keccak256(new TextEncoder().encode('btr.markstore.p8.v4')),
} as const;

/** The P8 class table off a `classes()` return; `null` for any other store id, including the
 *  other wire's. */
export function decodeP8Classes(ret: Hex, wire: 2 | 3 = 3): P8Classes | null {
  const w = (i: number) => BigInt(`0x${ret.slice(2 + 64 * i, 66 + 64 * i) || '0'}`);
  if (ret.length < 258 || w(3) !== BigInt(P8_STORE_ID[wire]) || w(0) === 0n) return null;
  return { laneCls: w(0), clsA: w(1), clsB: w(2) };
}

/** `lane`'s class `(ttl, maxDev, minSigma)`; all 0 when unlisted. */
export function p8ClassOf(c: P8Classes, lane: number): [number, number, number] {
  const k = Number((c.laneCls >> BigInt(3 * lane)) & 7n);
  const v = k === 0 ? 0n : k < 6 ? c.clsA >> BigInt(47 * (k - 1)) : c.clsB >> BigInt(47 * (k - 6));
  return [Number(v & 0xfffn), Number((v >> 12n) & 0x7ffn), Number((v >> 23n) & 0xffffffn)];
}

/** P8 conf code → bps: exact below 32, the table to 60, 65535 from 61. */
export function p8Conf(code: number): number {
  return code < 32 ? code : code < 61 ? P8_CONF_TABLE[code - 32]! : 0xffff;
}

/** `MarkP8Lib.CONF_FINE`: fine codes 11..31 in tenths of a bp (9 bits each); ≤10 are bps. */
const P8_CONF_FINE = 0x1328237578a0441d0c454238f0662c1288036170a0441c0cn;
/** A fine lane's conf code → bps: codes ≤10 exact, 11..31 tenths, 32..61 the plain table. */
export function p8ConfFine(code: number): number {
  return code <= 10
    ? code
    : code < 32
      ? Number((P8_CONF_FINE >> BigInt(9 * (code - 11))) & 0x1ffn)
      : p8Conf(code);
}

/** P8 σ8 → pbps, never below the class floor (0 reads it exactly). */
export function p8Sigma(s8: number, floor: number): number {
  return s8 === 0 ? floor : Math.max(floor, (16 | (s8 & 15)) * 2 ** ((s8 >> 4) + 2));
}

/** Word slot of `lane` in a P8 store, 4 lanes per word (core `p8::word_slot`). Wire 3 has ONE
 *  tier at `MS + (lane >> 2)`; wire 2 keeps tier `t` (1 = P, 2 = R) at `MS + (t - 1) << 4 | g`. */
export function p8TierSlot(tier: 1 | 2, lane: number, wire: 2 | 3 = 3): bigint {
  if (wire === 3) {
    if (tier !== 1) throw new Error('wire 3 P8 store has no R tier');
    return MARK_STORE_V10.MS + BigInt(lane >> 2);
  }
  return MARK_STORE_V5.MS + (BigInt(tier - 1) << 4n) + BigInt(lane >> 2);
}

/** `lane`'s store word from its P8 word(s): `Pool.fallback`'s decode plus the class minSigma at
 *  `MIN_SIGMA_SHIFT` (the D2b field), so `decodeStoreWord` reads it unchanged. Byte-identical to
 *  core `p8::store_word`. Lane at 56j: mant u24 | e6 24 | age u12 30 | σ8 42 | st u6 50 (62 halted,
 *  63 dark); clock u32 at 224. Wire 3 (1bfe04ed): ONE tier word, `rw` ignored; clock and age
 *  count 250 ms ticks mod 2^32, so the decode needs `nowSecs` (the chain's `block.timestamp`).
 *  Wire 2 (v1 fleet): P and R tier words, both clocks in seconds, `nowSecs` unused. `fine` selects
 *  the v14 fine-lane conf table (`CONF_FINE`, tenths of a bp) for stored codes < 32. */
export function p8StoreWord(
  pw: Hex,
  rw: Hex | null,
  lane: number,
  c: P8Classes,
  nowSecs: number,
  wire: 2 | 3 = 3,
  fine = false,
): Hex {
  const sh = BigInt(56 * (lane & 3));
  const P = BigInt(pw);
  const p = (P >> sh) & ((1n << 56n) - 1n);
  const M30 = 0x3fffffffn;
  const nt = BigInt(nowSecs) * 4n;
  if ((p & M30) === 0n && p >> 50n < 62n) return `0x${'0'.repeat(64)}`;
  const [ttl, maxDev, floor] = p8ClassOf(c, lane);
  const tier = (v: bigint, tw: bigint, cs: bigint): bigint => {
    const st = v >> 50n;
    // The lane's tick (clock - age, mod 2^32) unwrapped to within +-2^31 ticks of now, floored to
    // its second; 0 before genesis.
    const d = (((tw >> 224n) - ((v >> 30n) & 0xfffn) - nt) & 0xffffffffn) ^ 0x80000000n;
    const o = nt + d - 0x80000000n;
    const obs =
      wire === 2 ? ((tw >> 224n) - ((v >> 30n) & 0xfffn)) & 0xffffffffn : o > 0n ? o >> 2n : 0n;
    const live = st < 62n && (v & M30) !== 0n;
    const f = ((v & 0xffffffn) | ((v & 0x3f000000n) << 1n)) + 0x21000000n;
    const conf = fine ? p8ConfFine(Number(st)) : p8Conf(Number(st));
    return (obs << 32n) | (live ? f | (BigInt(conf) << cs) : 0n);
  };
  let w =
    tier(p, P, 91n) |
    (BigInt(p8Sigma(Number((p >> 42n) & 0xffn), floor)) << 64n) |
    (BigInt(ttl) << 107n) |
    (BigInt(maxDev) << 123n) |
    (BigInt(p >> 50n === 62n) << 134n) |
    (BigInt(floor) << BigInt(MARK_STORE_V10.MIN_SIGMA_SHIFT));
  if (wire === 2) {
    if (rw === null) throw new Error('wire 2 P8 store word needs the R tier word');
    const R = BigInt(rw);
    const r = (R >> sh) & ((1n << 56n) - 1n);
    const m = MARK_WORD_WIRE2;
    w |=
      (tier(r, R, 64n) << BigInt(m.REF_SHIFT)) |
      (BigInt(ttl) << BigInt(m.REF_TTL_SHIFT)) |
      (BigInt(r >> 50n === 62n) << BigInt(m.REF_HALT_SHIFT));
  }
  return `0x${w.toString(16).padStart(64, '0')}`;
}

/** The impl store's P8 class table, the only layout `Pool`'s constructor admits. Throws on a failed
 *  or reverted read or a table without the P8 id: no mark (fail closed). */
async function readP8Classes(
  provider: Eip1193Provider,
  impl: Address,
  wire: 2 | 3,
): Promise<P8Classes> {
  const r = (await provider.request({
    method: 'eth_call',
    params: [{ to: impl, data: CLASSES_SELECTOR }, 'latest'],
  })) as Hex;
  const c = decodeP8Classes(r, wire);
  if (!c) throw new Error(`classes() of ${impl} is not a P8 table`);
  return c;
}

/** A leg's feed(s) as its pool prices them. v14 reads the mark store IN the pool (MARKS 22..37,
 *  LANE_CLS 16, CLS_A/B 38/39); 5..12 read the impl's P8 store, the wire following the storage
 *  version (`wireOf`). Wire 3 reads the one lane word; wire 2 reads both tier words. */
export async function readMarks(
  provider: Eip1193Provider,
  pool: Address,
  token: Address,
  nowSecs = Math.floor(Date.now() / 1000),
): Promise<{ primary: MarkWord; ref: MarkWord | null }> {
  const info = await readPoolLayout(provider, pool);
  const key = await resolveTokenStorageKey(provider, pool, token);
  if (info.layout === 14) {
    const w = await v14LegWords(provider, pool, key, info);
    if (!w) throw new Error(`readMarks: token ${token} is not a listed leg of ${pool}`);
    const b = Number((w.key >> 27n) & 0xffn);
    const lane = laneOfKey(w.key, isV15Layout(info));
    // v15 lanes 64..127: MARKS_HI and LANE_CLS_HI, indexed by lane − 64 (same word shape)
    const hi = lane >= V15_LANE_LO;
    const l = hi ? lane - V15_LANE_LO : lane;
    const rawFlags = Number(w.key & 0xffffn);
    const leg = {
      internal: (b & 64) !== 0,
      uoa: (b & 128) !== 0,
      refBandBps: ((rawFlags >> 9) & 0xf) * DEPEG_STEP_BPS,
    };
    const [marksWord, laneCls, clsA, clsB] = await readSlots(provider, pool, [
      (hi ? V15_SLOTS.MARKS_HI : V14_SLOTS.MARKS) + BigInt(l >> 2),
      hi ? V15_SLOTS.LANE_CLS_HI : V14_SLOTS.LANE_CLS,
      V14_SLOTS.CLS_A,
      V14_SLOTS.CLS_B,
    ]);
    const cls: P8Classes = {
      laneCls: laneCls!,
      clsA: clsA!,
      clsB: clsB!,
    };
    const fine = ((cls.laneCls >> BigInt(192 + l)) & 1n) !== 0n;
    return decodeStoreWord(
      p8StoreWord(`0x${marksWord!.toString(16).padStart(64, '0')}`, null, l, cls, nowSecs, 3, fine),
      leg,
      3,
    );
  }
  const wire = wireOf(info.storageVersion);
  const [slot2, implWord] = await Promise.all([
    assetSlot(provider, pool, key).then((a) => getStorageAt(provider, pool, a + 2n)),
    getStorageAt(provider, pool, IMPL_SLOT),
  ]);
  const leg = decodeLegOracle(slot2, info.layout);
  const impl = addressAt(implWord, 0);
  const cls = await readP8Classes(provider, impl, wire);
  const [pw, rw] = await Promise.all([
    getStorageAt(provider, impl, p8TierSlot(1, leg.lane, wire)),
    wire === 2 ? getStorageAt(provider, impl, p8TierSlot(2, leg.lane, wire)) : null,
  ]);
  return decodeStoreWord(p8StoreWord(pw, rw, leg.lane, cls, nowSecs, wire), leg, wire);
}
