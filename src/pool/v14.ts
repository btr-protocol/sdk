/**
 * Live v14 reads (`Pool.storageVersion() == 14`): which ABI a pool speaks, its leg ids, and the
 * gates a swap passes. Every reader checks `storageVersion()` at the block it reads, so a pool is
 * never decoded through another generation's surface.
 */

import { POOL_ABI } from '../abis/Pool.js';
import { abiGenerationOf } from '../abis/generation.js';
import { type Abi, decodeFn, encodeFn } from '../eth/abi.js';
import { checksumAddress } from '../eth/index.js';
import type { Address, Eip1193Provider, Hex } from '../eth/types.js';
import type { Swap14 } from './events.js';
import { type PoolSwapState, canSwap } from './flags.js';

/** Block for a read: a number or a tag. */
export type BlockRef = bigint | number | 'latest' | 'safe' | 'finalized';
const tagOf = (b: BlockRef): string => (typeof b === 'string' ? b : `0x${BigInt(b).toString(16)}`);

async function view<T>(
  provider: Eip1193Provider,
  pool: Address,
  block: string,
  functionName: string,
  args: unknown[] = [],
): Promise<T> {
  const data = encodeFn({ abi: POOL_ABI, functionName, args });
  const out = (await provider.request({
    method: 'eth_call',
    params: [{ to: pool, data }, block],
  })) as Hex;
  return decodeFn<T>({ abi: POOL_ABI, functionName, data: out });
}

/** `storageVersion()` at `block` (the selector is the same on every generation). */
export async function readStorageVersion(
  provider: Eip1193Provider,
  pool: Address,
  block: BlockRef = 'latest',
): Promise<number> {
  return Number(await view<bigint>(provider, pool, tagOf(block), 'storageVersion'));
}

async function requireV14(provider: Eip1193Provider, pool: Address, at: string, who: string) {
  const v = Number(await view<bigint>(provider, pool, at, 'storageVersion'));
  if (v !== 14) throw new Error(`${who}: ${pool} is storageVersion ${v}, not 14`);
}

/** The Pool ABI a pool speaks, picked by its own `storageVersion()` (bundled for chain 143: 5..9
 *  v1, 12 the pre-v14 v2 pool, 14 the live pool). Throws on a version with no generation. */
export async function readPoolAbi(
  provider: Eip1193Provider,
  pool: Address,
  chainId = 143,
): Promise<{ storageVersion: number; generation: string; abi: Abi }> {
  const storageVersion = await readStorageVersion(provider, pool);
  const generation = abiGenerationOf(storageVersion);
  // Lazy: the bundled generations are large and the pool barrel rides the front's shell.
  const { fetchAbi } = await import('../abis/fetch.js');
  return { storageVersion, generation, abi: await fetchAbi('Pool', chainId, generation) };
}

// ─────────────────────────────────────────────────────────────
// Leg ids
// ─────────────────────────────────────────────────────────────

/** A v14 pool's leg ids at one block. */
export interface LegMap {
  /** `legEpoch()`: +1 per retier. A map is stale once the pool's epoch moves. */
  epoch: number;
  /** Leg id -> token. */
  tokenOf: ReadonlyMap<number, Address>;
  /** Lower-cased token -> leg id. */
  idOf: ReadonlyMap<string, number>;
}

/**
 * `pool`'s leg ids at `block`: `getLegs()`, then `legIdOf(token)` for each, bracketed by
 * `legEpoch()`. Requires storageVersion 14 at that block (a v12 pool has no leg ids). Throws when a
 * listed token reports no id, two tokens share one, or the epoch moved between the bookends (a
 * retier landed mid-read on a moving tag; pin a block number).
 */
export async function readLegMap(
  provider: Eip1193Provider,
  pool: Address,
  block: BlockRef = 'latest',
): Promise<LegMap> {
  const at = tagOf(block);
  await requireV14(provider, pool, at, 'readLegMap');
  const before = Number(await view<bigint>(provider, pool, at, 'legEpoch'));
  const tokens = await view<Address[]>(provider, pool, at, 'getLegs');
  const ids = await Promise.all(
    tokens.map((t) => view<[bigint, boolean]>(provider, pool, at, 'legIdOf', [t])),
  );
  const after = Number(await view<bigint>(provider, pool, at, 'legEpoch'));
  if (before !== after)
    throw new Error(`readLegMap: legEpoch moved ${before} -> ${after} during the read`);
  const tokenOf = new Map<number, Address>();
  const idOf = new Map<string, number>();
  tokens.forEach((t, i) => {
    const [id, ok] = ids[i];
    if (!ok) throw new Error(`readLegMap: listed token ${t} has no leg id`);
    const n = Number(id);
    if (tokenOf.has(n)) throw new Error(`readLegMap: leg id ${n} names two tokens`);
    tokenOf.set(n, checksumAddress(t));
    idOf.set(t.toLowerCase(), n);
  });
  return { epoch: after, tokenOf, idOf };
}

/** A `Swap14` with its leg ids resolved to tokens. */
export interface ResolvedSwap14 extends Swap14 {
  tokenIn: Address;
  tokenOut: Address;
}

/** Resolve a decoded `Swap14`'s leg ids through `legs`. Throws on an id the map does not hold (a
 *  map of another epoch, or of another pool). */
export function resolveSwap14(s: Swap14, legs: LegMap): ResolvedSwap14 {
  const tokenIn = legs.tokenOf.get(s.inId);
  const tokenOut = legs.tokenOf.get(s.outId);
  if (!tokenIn || !tokenOut)
    throw new Error(`resolveSwap14: leg id ${tokenIn ? s.outId : s.inId} not in the map`);
  return { ...s, tokenIn, tokenOut };
}

// ─────────────────────────────────────────────────────────────
// Gates
// ─────────────────────────────────────────────────────────────

/** A v14 pool's swap gates for one pair (and caller), read at one block. */
export interface SwapGateRead extends PoolSwapState {
  /** Raw v14 words (`getRiskFlags`), FLAGS_V14 numbering. */
  flagsIn: number;
  flagsOut: number;
  /** `inSwapGate(caller)` or `caller` in `hotGate()` (`LY.isSwapMember`); false without a caller. */
  member: boolean;
  /** {@link canSwap} over the fields above. */
  canSwap: boolean;
}

/** Read the gates `canSwap(tokenIn, tokenOut)` decides on: both raw leg words, `poolHalt()`,
 *  `swapGated()` and, given a `caller`, `inSwapGate(caller)` + `hotGate()`. Requires storageVersion 14. */
export async function readSwapGates(
  provider: Eip1193Provider,
  pool: Address,
  tokenIn: Address,
  tokenOut: Address,
  o: { caller?: Address; block?: BlockRef } = {},
): Promise<SwapGateRead> {
  const at = tagOf(o.block ?? 'latest');
  await requireV14(provider, pool, at, 'readSwapGates');
  const caller = o.caller?.toLowerCase();
  const [fi, fo, halt, gated, listed, hot] = await Promise.all([
    view<bigint>(provider, pool, at, 'getRiskFlags', [tokenIn]),
    view<bigint>(provider, pool, at, 'getRiskFlags', [tokenOut]),
    view<bigint>(provider, pool, at, 'poolHalt'),
    view<boolean>(provider, pool, at, 'swapGated'),
    o.caller ? view<boolean>(provider, pool, at, 'inSwapGate', [o.caller]) : false,
    o.caller ? view<readonly Address[]>(provider, pool, at, 'hotGate') : [],
  ]);
  const member = listed || hot.some((g) => g.toLowerCase() === caller);
  const state = { poolHalt: Number(halt), swapGated: gated };
  const flagsIn = Number(fi);
  const flagsOut = Number(fo);
  return {
    ...state,
    flagsIn,
    flagsOut,
    member,
    canSwap: canSwap(flagsIn, flagsOut, state, member),
  };
}
