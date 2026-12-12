// A storageVersion-14 leg word in the v12 numbering every sdk constant (and the front, and the back)
// is written in. v14 (`Pool.storageVersion() == 14`) stores `Asset.flags` in the v13 numbering
// (`FLAGS_V14`) and moved the per-leg DEPOSIT_GATED / SWAP_GATED bits to pool-wide gates
// (`swapGated()` / `depositGated()`). Same fold as back `crates/common/src/flags.rs` `v12_of_v13`
// (the inverse of dex-evm `MigrateV14Lib.remapFlags`) and front `src/lib/poolVersion.ts`.

import {
  COOP_ENABLED_BIT,
  DEPOSIT_GATED_BIT,
  FLAGS_V14,
  FLASH_ENABLED_BIT,
  HALT_BIT,
  LIABILITY_SWAP_ENABLED_BIT,
  PEGGED_BIT,
  STALE_GRACE_BIT,
  SWAP_ENABLED_BIT,
  SWAP_GATED_BIT,
  TOKEN_EXOTIC_BIT,
} from '../abis/solidity.generated.js';

/** `PoolConstantsLib.CLASS_ROWS_BIT` (v12 bit 7 = v13 bit 7): the leg has a peg family or a risk
 *  row (store-owned flag). Defined here (not storage.ts) so storage can import the fold without a
 *  cycle. */
export const CLASS_ROWS_BIT = 1 << 7;
/** `PoolConstantsLib.KNEE_BIT`: the leg carries a knee (`Asset.kneeBits`, κ₂ > 0); v12 bit 1,
 *  v13/v14 bit 8. `readLegCov` picks the bit by layout. */
export const KNEE_BIT = 1 << 1;

/** The pool-wide gates of a v14 pool (`swapGated()` / `depositGated()`). A v14 leg word carries no
 *  gate of its own: the gate is what these reads say. */
export interface PoolGates {
  swapGated: boolean;
  depositGated: boolean;
}

/** The v12 depeg code sits at `Asset.flags` 12..15 (`DEPEG_STEP_BPS` codes; v13 moved it to 9..12).
 *  Not in the generated surface (`tools/consts.py` emits no v12 DEPEG_*); same `<< 12` as back
 *  `crates/common/src/flags.rs:70` (`v12_of_v13`) and its v12 `DEPEG_MASK` 0xF000. */
const V12_DEPEG_SHIFT = 12;

/** v13 bit → v12 bits. v13 SWAP also opens liability swaps and cross exits, so it sets both v12
 *  enables; v13 STALE_GRACE lands on v12 bit 2, which neither halts nor opens.
 *
 *  LOSSY, one way. `MigrateV14Lib.remapFlags` (dex-evm e3472d0f, ~L101-118) sees the v12 word
 *  SWAP-on/LIABILITY-off and closes the pool swap gate for that leg, because v12 then had no
 *  ungated liability swap; the v13 word carries only the single SWAP bit. Folding it back therefore
 *  always sets BOTH v12 bits, so a leg that was SWAP-on/LIABILITY-off reads LIABILITY-on after the
 *  fold. That is the intended canonical direction (v13 is the server's numbering); consumers that
 *  must distinguish the two read the raw word/gate, never this fold. */
const V13_TO_V12: readonly (readonly [number, number])[] = [
  [FLAGS_V14.HALT_BIT, HALT_BIT],
  [FLAGS_V14.SWAP_ENABLED_BIT, SWAP_ENABLED_BIT | LIABILITY_SWAP_ENABLED_BIT],
  [FLAGS_V14.FLASH_ENABLED_BIT, FLASH_ENABLED_BIT],
  [FLAGS_V14.COOP_ENABLED_BIT, COOP_ENABLED_BIT],
  [FLAGS_V14.STALE_GRACE_BIT, STALE_GRACE_BIT],
  [FLAGS_V14.PEGGED_BIT, PEGGED_BIT],
  [FLAGS_V14.TOKEN_EXOTIC_BIT, TOKEN_EXOTIC_BIT],
  [FLAGS_V14.CLASS_ROWS_BIT, CLASS_ROWS_BIT],
  [FLAGS_V14.KNEE_BIT, KNEE_BIT],
];

/** A v13-numbered raw leg word (a v14 pool's `getAsset().flags` / `getRiskFlags`) folded to the v12
 *  numbering, with the pool-wide gates set on the v12 per-leg gate bits. */
export function v12FlagsOfV13(word: number, gates: PoolGates): number {
  let f = 0;
  for (const [v13, v12] of V13_TO_V12) if (word & v13) f |= v12;
  f |= ((word & FLAGS_V14.DEPEG_MASK) >> FLAGS_V14.DEPEG_SHIFT) << V12_DEPEG_SHIFT;
  if (gates.swapGated) f |= SWAP_GATED_BIT;
  if (gates.depositGated) f |= DEPOSIT_GATED_BIT;
  return f;
}

/** A leg's raw `Asset.flags` as the v12-numbered word every sdk predicate reads. storageVersion 14
 *  folds through {@link v12FlagsOfV13} and needs the pool's gates: without them the word is unknown
 *  (`undefined`, never a guess from v12 bits). A version above 14 is an unknown future layout:
 *  `undefined` (fail closed). Everything below 14 passes through unchanged: v1 (5..9) and 12 are
 *  v12-numbered words, and 0 (a back that predates the field), 10, 11 and 13 reach here only as
 *  words the back already served (the front's `poolLayoutOf` refuses them before any chain read).
 *  The front re-exports this function (`src/lib/poolVersion.ts`): one fold, one gate. */
export function canonicalFlags(
  raw: number,
  storageVersion: number,
  gates?: PoolGates,
): number | undefined {
  if (storageVersion > 14) return undefined;
  if (storageVersion < 14) return raw;
  return gates ? v12FlagsOfV13(raw, gates) : undefined;
}

// ─────────────────────────────────────────────────────────────
// v14 raw words (storageVersion 14): read without folding
// ─────────────────────────────────────────────────────────────

/** `poolHalt()` kill bits of a v14 pool (dex-evm `LayoutV14Lib.HALT_*`): FLASH_KILL closes both
 *  flash doors and the coop flash-swap, COOP_KILL every coop door. REDIRECT sends every hot swap
 *  entry on to its ColdRef twin, which runs the same leg and swap gates: a reroute, not a refusal. */
export const POOL_HALT_V14 = { FLASH_KILL: 1, COOP_KILL: 2, REDIRECT: 4 } as const;

/** Leg halt reasons (`IAdmin.HALT_*`, one bit each, `Admin.haltReasons`): the leg is halted while
 *  any is set. Same bits on v14 and v15; v15 (D-073, D-076) changes who lifts them, `haltLift`. */
export const HALT_REASON = {
  MANUAL: 1 << 0,
  SEAT: 1 << 1,
  DEVIATION: 1 << 2,
  DARK: 1 << 3,
  COVERAGE: 1 << 4,
  DEPEG: 1 << 5,
  EXPLOIT: 1 << 6,
} as const;
export type HaltReason = keyof typeof HALT_REASON;
/** `IAdmin.HALT_REASON_FLAG`: the `src` header of a reasons mask in `haltAsset` / `unhaltAsset`. */
export const HALT_REASON_FLAG = 1 << 15;

/** The `src` of `Admin.haltAsset` / `unhaltAsset` for a reasons mask (any other src reverts, but
 *  the two kill bits `COOP_ENABLED` / `FLASH_ENABLED`). */
export const haltSrc = (mask: number): number => HALT_REASON_FLAG | (mask & 0x7f);

/** The reasons set in a `haltReasons` mask, in bit order. */
export function haltReasonsOf(mask: number): HaltReason[] {
  return (Object.keys(HALT_REASON) as HaltReason[]).filter((k) => (mask & HALT_REASON[k]) !== 0);
}

/** How a reason lifts on v15 (D-073 / D-076; `IAdmin` table):
 *  - `live-proof`: DEVIATION / DARK, feed reasons: no timelock, lifted once the lane proves LIVE
 *    (an observation after the last oracle raise), by the guardian or the seat with that proof,
 *    or the owner;
 *  - `owner-or-seat`: SEAT, COVERAGE, DEPEG;
 *  - `owner-now-seat-after-notice`: MANUAL / EXPLOIT, unexpected issues: the owner at once; a seat
 *    only once the LISTING delay has passed since `lastRaiseAt` (its own raises included); never a
 *    steward. */
export type HaltLift = 'live-proof' | 'owner-or-seat' | 'owner-now-seat-after-notice';
export function haltLift(r: HaltReason): HaltLift {
  if (r === 'DEVIATION' || r === 'DARK') return 'live-proof';
  if (r === 'MANUAL' || r === 'EXPLOIT') return 'owner-now-seat-after-notice';
  return 'owner-or-seat';
}

/** The second a seat may lift MANUAL / EXPLOIT (D-076): `lastRaiseAt + listingDelay`. */
export const seatLiftAt = (lastRaiseAt: number, listingDelay: number): number =>
  lastRaiseAt + listingDelay;

/** The pool-wide state a v14 swap check reads beside the two leg words. */
export interface PoolSwapState {
  /** `poolHalt()`: {@link POOL_HALT_V14} bits. */
  poolHalt: number;
  /** `swapGated()`: the GATE_SWAPS gate is closed, only `swapGate` members may swap. */
  swapGated: boolean;
}

/** A raw v14 leg word (`getRiskFlags` / `getAsset().flags` on storageVersion 14), named. */
export interface LegFlagsV14 {
  halted: boolean;
  swapEnabled: boolean;
  flashEnabled: boolean;
  coopEnabled: boolean;
  staleGrace: boolean;
  pegged: boolean;
  tokenExotic: boolean;
  classRows: boolean;
  knee: boolean;
  /** Depeg code (`DEPEG_STEP_BPS` steps); 0 = none. */
  depegCode: number;
}

/** Name the bits of a raw v14 leg word. Throws on a bit the v14 layout does not define (13-15 are
 *  refused on chain, so one here means the word is not a v14 word). */
export function legFlagsV14(word: number): LegFlagsV14 {
  if (!Number.isInteger(word) || word < 0 || (word & ~FLAGS_V14.KNOWN_FLAGS_MASK) !== 0)
    throw new Error(`legFlagsV14: ${word} is not a v14 flags word`);
  return {
    halted: (word & FLAGS_V14.HALT_BIT) !== 0,
    swapEnabled: (word & FLAGS_V14.SWAP_ENABLED_BIT) !== 0,
    flashEnabled: (word & FLAGS_V14.FLASH_ENABLED_BIT) !== 0,
    coopEnabled: (word & FLAGS_V14.COOP_ENABLED_BIT) !== 0,
    staleGrace: (word & FLAGS_V14.STALE_GRACE_BIT) !== 0,
    pegged: (word & FLAGS_V14.PEGGED_BIT) !== 0,
    tokenExotic: (word & FLAGS_V14.TOKEN_EXOTIC_BIT) !== 0,
    classRows: (word & FLAGS_V14.CLASS_ROWS_BIT) !== 0,
    knee: (word & FLAGS_V14.KNEE_BIT) !== 0,
    depegCode: (word & FLAGS_V14.DEPEG_MASK) >> FLAGS_V14.DEPEG_SHIFT,
  };
}

/**
 * Whether a `swap_qe` `legIn -> legOut` passes a v14 pool's gates, from the two raw leg words:
 * both legs SWAP_ENABLED and not halted (`SwapKernel` checks `HALT_MASK | SWAP_ENABLED_BIT` on
 * each), and the swap gate open or `member` (hot gate or `swapGate` list, `LY.isSwapMember`).
 * REDIRECT does not refuse (the ColdRef twin runs the same gates). Gates only: a quote can still
 * refuse on price, staleness or coverage, and `swapPrepaid` also refuses TOKEN_EXOTIC and
 * open-flash-window legs.
 */
export function canSwap(
  legIn: number,
  legOut: number,
  pool: PoolSwapState,
  member = false,
): boolean {
  const open = (w: number) =>
    (w & (FLAGS_V14.HALT_MASK | FLAGS_V14.SWAP_ENABLED_BIT)) === FLAGS_V14.SWAP_ENABLED_BIT;
  return open(legIn) && open(legOut) && (!pool.swapGated || member);
}
