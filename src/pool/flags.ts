// A storageVersion-14 leg word in the v12 numbering every sdk constant (and the front, and the back)
// is written in. v14 (`Pool.storageVersion() == 14`) stores `Asset.flags` in the v13 numbering
// (`FLAGS_V13`) and moved the per-leg DEPOSIT_GATED / SWAP_GATED bits to pool-wide gates
// (`swapGated()` / `depositGated()`). Same fold as back `crates/common/src/flags.rs` `v12_of_v13`
// (the inverse of dex-evm `MigrateV14Lib.remapFlags`) and front `src/lib/poolVersion.ts`.

import {
  COOP_ENABLED_BIT,
  DEPOSIT_GATED_BIT,
  FLAGS_V13,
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
  [FLAGS_V13.HALT_BIT, HALT_BIT],
  [FLAGS_V13.SWAP_ENABLED_BIT, SWAP_ENABLED_BIT | LIABILITY_SWAP_ENABLED_BIT],
  [FLAGS_V13.FLASH_ENABLED_BIT, FLASH_ENABLED_BIT],
  [FLAGS_V13.COOP_ENABLED_BIT, COOP_ENABLED_BIT],
  [FLAGS_V13.STALE_GRACE_BIT, STALE_GRACE_BIT],
  [FLAGS_V13.PEGGED_BIT, PEGGED_BIT],
  [FLAGS_V13.TOKEN_EXOTIC_BIT, TOKEN_EXOTIC_BIT],
  [FLAGS_V13.CLASS_ROWS_BIT, CLASS_ROWS_BIT],
  [FLAGS_V13.KNEE_BIT, KNEE_BIT],
];

/** A v13-numbered raw leg word (a v14 pool's `getAsset().flags` / `getRiskFlags`) folded to the v12
 *  numbering, with the pool-wide gates set on the v12 per-leg gate bits. */
export function v12FlagsOfV13(word: number, gates: PoolGates): number {
  let f = 0;
  for (const [v13, v12] of V13_TO_V12) if (word & v13) f |= v12;
  f |= ((word & FLAGS_V13.DEPEG_MASK) >> FLAGS_V13.DEPEG_SHIFT) << V12_DEPEG_SHIFT;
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
