/**
 * v14 pool events (`Pool.storageVersion() == 14`).
 *
 * `Swap14` replaces the v12 `Swapped`. The hot path emits it with a raw `log1` (topic0 only, no
 * indexed argument, six packed data words; dex-evm src/hot/SwapKernel.sol:50-61,248-277), the
 * reference path as a non-indexed event of the same signature (src/cold/ColdRefLib.sol:35,303):
 *
 *   w0 = sender u160 | inId u8 @160 | outId u8 @168 | spreadPbps u16 @176
 *   w1 = recipient u160
 *   w2 = amountIn u128 | amountOut u128 @128
 *   w3 = protoFee u128 | lpFee u128 @128
 *   w4 = markPrice u128 | midPrice u128 @128   (WAD, out per in, saturating at 2^128 - 1)
 *   w5 = covToll u128
 *
 * The legs are leg IDS, not addresses: resolve them with `readLegMap` + `resolveSwap14`
 * (./v14.ts: `getLegs()` + `legIdOf`) read at the log's block. A retier swaps two ids and bumps
 * `legEpoch()`, so a map is valid only for the block range its epoch covers.
 *
 * `LiabilitySwapped` keeps its name and grew to 8 fields on v14 (`IPool.LiabilitySwapped`).
 */

import { checksumAddress, keccak256Input } from '../eth/index.js';
import type { Address, Hex } from '../eth/types.js';

/** `keccak256("Swap14(uint256,uint256,uint256,uint256,uint256,uint256)")`. */
export const SWAP14_TOPIC: Hex = keccak256Input(
  'Swap14(uint256,uint256,uint256,uint256,uint256,uint256)',
);
/** `keccak256("LiabilitySwapped(address,address,address,uint256,uint256,uint256,uint256,uint256)")`. */
export const LIABILITY_SWAPPED_TOPIC: Hex = keccak256Input(
  'LiabilitySwapped(address,address,address,uint256,uint256,uint256,uint256,uint256)',
);

/** The log fields a decoder reads (an `eth_getLogs` / receipt log satisfies it). */
export interface RawLog {
  topics: readonly Hex[];
  data: Hex;
}

/** One decoded `Swap14`. Amounts are raw token units; prices WAD (out per in). */
export interface Swap14 {
  sender: Address;
  recipient: Address;
  inId: number;
  outId: number;
  spreadPbps: number;
  amountIn: bigint;
  amountOut: bigint;
  /** The quote's protocol split, booked at harvest. */
  protoFee: bigint;
  lpFee: bigint;
  markPrice: bigint;
  midPrice: bigint;
  covToll: bigint;
}

/** One decoded v14 `LiabilitySwapped` (8 fields). LP amounts are receipt shares. */
export interface LiabilitySwapped {
  sender: Address;
  tokenIn: Address;
  tokenOut: Address;
  lpAmountIn: bigint;
  lpAmountOut: bigint;
  haircut: bigint;
  fees: bigint;
  tolls: bigint;
}

const M8 = 0xffn;
const M16 = 0xffffn;
const M128 = (1n << 128n) - 1n;
const M160 = (1n << 160n) - 1n;

/** The data words of a log, refusing any length but `n` words. */
function words(data: Hex, n: number, what: string): bigint[] {
  const hex = data.slice(2);
  if (!data.startsWith('0x') || hex.length !== n * 64 || !/^[0-9a-fA-F]*$/.test(hex))
    throw new Error(`${what}: data must be ${n} words, got ${hex.length / 2} bytes`);
  return Array.from({ length: n }, (_, i) => BigInt(`0x${hex.slice(i * 64, i * 64 + 64)}`));
}

const addr = (w: bigint): Address =>
  checksumAddress(`0x${(w & M160).toString(16).padStart(40, '0')}`);
const same = (a: Hex | undefined, b: Hex) => a?.toLowerCase() === b.toLowerCase();

/** Whether `log` is a `Swap14` (topic0, no indexed topics). */
export const isSwap14 = (log: RawLog): boolean =>
  log.topics.length === 1 && same(log.topics[0], SWAP14_TOPIC);

/** Decode one `Swap14` log. Throws on another topic, an indexed topic or a data length other than
 *  six words: a packed word is never read off a log it does not describe. */
export function decodeSwap14(log: RawLog): Swap14 {
  if (!isSwap14(log)) throw new Error('decodeSwap14: not a Swap14 log');
  const [w0, w1, w2, w3, w4, w5] = words(log.data, 6, 'decodeSwap14');
  return {
    sender: addr(w0),
    inId: Number((w0 >> 160n) & M8),
    outId: Number((w0 >> 168n) & M8),
    spreadPbps: Number((w0 >> 176n) & M16),
    recipient: addr(w1),
    amountIn: w2 & M128,
    amountOut: w2 >> 128n,
    protoFee: w3 & M128,
    lpFee: w3 >> 128n,
    markPrice: w4 & M128,
    midPrice: w4 >> 128n,
    covToll: w5,
  };
}

/** Decode one v14 `LiabilitySwapped` log (3 indexed addresses, 5 data words). Throws on a v12
 *  shape or another event. */
export function decodeLiabilitySwapped(log: RawLog): LiabilitySwapped {
  if (log.topics.length !== 4 || !same(log.topics[0], LIABILITY_SWAPPED_TOPIC))
    throw new Error('decodeLiabilitySwapped: not a v14 LiabilitySwapped log');
  const [lpAmountIn, lpAmountOut, haircut, fees, tolls] = words(
    log.data,
    5,
    'decodeLiabilitySwapped',
  );
  const topic = (i: number) => addr(BigInt(log.topics[i]));
  return {
    sender: topic(1),
    tokenIn: topic(2),
    tokenOut: topic(3),
    lpAmountIn,
    lpAmountOut,
    haircut,
    fees,
    tolls,
  };
}
