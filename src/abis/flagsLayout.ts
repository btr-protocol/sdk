/**
 * Pool flag-word layout.
 *
 * The numbering moved at the v13 storage generation (`PoolConstantsLib.FLAGS_LAYOUT = 1`, the M2
 * `STORAGE_VERSION = 13`): `PEGGED` 8 -> 32, `COOP_ENABLED` 2048 -> 8, the depeg field 12..15 ->
 * 9..12, `CLASS_ROWS`/`KNEE` move, and the per-leg deposit/swap gate bits leave the word for the
 * pool-wide `depositGated()`/`swapGated()`. So a word decodes only under the layout it was read in.
 *
 * The pool stores that generation in `PoolStorage.flagsLayout` (0 = v12 numbering, 1 = v13). A pool
 * upgraded to the v13 code reads 0 until its Safe batch runs `remapFlags`, so the STORED field, not
 * the deploy date, decides. `storageVersion` is only a fallback for a snapshot that did not carry
 * `flagsLayout`, and only where the numbering is unambiguous: 5..9 = v1, 12 = v12. A `storageVersion
 * >= 13` with no served `flagsLayout` THROWS — the back refuses it too, because the v13 numbering is
 * not inferable from the version alone (an upgraded pool reads `flagsLayout` 0 until `remapFlags`).
 * Neither known nor unknown is defaulted to v12: an unreadable pair throws, exactly as
 * `storage.layoutOf` refuses a version it has no slot table for.
 *
 * A back-served leg word is raw too: `/v1/pools/state` serves `legs[].flags` exactly as the chain
 * wrote it, so it decodes under the pool's served `flagsLayout` (`flagsLayoutOf`), never a fixed
 * generation. The pool also serves `depositGated`/`swapGated`; pass them to {@link decodeFlags} for a
 * v13 word, whose gates left the leg for the pool.
 */
import { FLAGS_V12 as FLAGS_V12_PUBLISHED, FLAGS_V13 } from './flagsLayout.generated.js';

export { FLAGS_V13 };

/**
 * The v12 flag word (storage version 12, the live v2 pool).
 *
 * The v12 release's `tools/consts.py` list predates `CLASS_ROWS_BIT`, `KNEE_BIT`, `DEPEG_MASK` and
 * `DEPEG_SHIFT`; the deployed `PoolConstantsLib` carries them and the v12 word sets them (the back
 * pins the values in `crates/common/src/flags.rs`). They join the generated surface here so a
 * regenerate from that release does not drop them. `FLAGS_LAYOUT` is a store byte, never a flag
 * bit, and is not part of any emitted word.
 */
export const FLAGS_V12 = {
  ...FLAGS_V12_PUBLISHED,
  CLASS_ROWS_BIT: 1 << 7,
  KNEE_BIT: 1 << 1,
  DEPEG_MASK: 0xf000,
  DEPEG_SHIFT: 12,
} as const;

/**
 * The v1 flag word (storage versions 5..9, the live one at 7).
 *
 * `PoolConstantsLib` there adds `HALT_ANCHOR_BIT` (bit 2): `collapseAnchor` raises it and only the
 * timelocked `setAnchor` clears it, so it is a halt the v12 layout deleted. Every other bit is the
 * v12 value. The live v1 legs read `0x0601` (halt | DEPOSIT_GATED | SWAP_GATED) with the anchor
 * clear, but the latch is settable, so it is decoded rather than assumed never to appear. v1 has
 * no `CLASS_ROWS_BIT`, `KNEE_BIT` or `STALE_GRACE_BIT`: those fields do not exist there.
 */
export const FLAGS_V1 = {
  HALT_BIT: 1,
  HALT_ANCHOR_BIT: 1 << 2,
  HALT_MASK: 1 | (1 << 2),
  HALT_SETTABLE_MASK: 1,
  SWAP_ENABLED_BIT: 1 << 4,
  LIABILITY_SWAP_ENABLED_BIT: 1 << 5,
  FLASH_ENABLED_BIT: 1 << 6,
  TOKEN_EXOTIC_BIT: 1 << 8,
  DEPOSIT_GATED_BIT: 1 << 9,
  SWAP_GATED_BIT: 1 << 10,
  COOP_ENABLED_BIT: 1 << 11,
  GATE_MASK: (1 << 9) | (1 << 10),
  ENABLE_MASK: (1 << 4) | (1 << 5) | (1 << 6) | (1 << 11),
  DEPEG_MASK: 0xf000,
  DEPEG_SHIFT: 12,
  KNOWN_FLAGS_MASK: 65397,
  FEED_HALT_BIT: 1,
  HOOK_FLAGS_MASK: 1,
  HOOK_PRE_OUTFLOW: 1,
} as const;

/** `PoolStorage.flagsLayout`: the numbering a raw leg word of this pool is written in. */
export const FLAGS_LAYOUT_V12 = 0;
export const FLAGS_LAYOUT_V13 = 1;

/** First `storageVersion` whose code writes the v13 word. The version alone is NOT enough to pick
 *  the layout at or above it: the stored per-pool `flagsLayout` must be served. */
export const FLAGS_V13_FIRST_VERSION = 13;

export type FlagsLayout = typeof FLAGS_V1 | typeof FLAGS_V12 | typeof FLAGS_V13;

export interface FlagsLayoutInput {
  /** `PoolStorage.flagsLayout`: 0 = v12, 1 = v13. Null/absent = unread. */
  flagsLayout?: number | null;
  /** `Pool.storageVersion()`, the fallback when `flagsLayout` is unread. */
  storageVersion?: number | null;
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/**
 * The layout a pool's raw flag word is written in.
 *
 * The stored `flagsLayout` byte decides; a byte that is present but not 0/1 throws rather than
 * guessing. Without it, fall back to `storageVersion` only where the numbering is unambiguous:
 * 5..9 = v1, 12 = v12. A `storageVersion >= 13` with no stored byte throws — the v13 numbering
 * cannot be inferred from the version, and the back refuses the same snapshot. Anything else
 * (retired 2..4/10/11, NaN, absent) throws too, mirroring `storage.layoutOf`: a word is never read
 * through another layout's bits.
 */
export function flagsLayoutOf(input?: FlagsLayoutInput): FlagsLayout {
  const stored = input?.flagsLayout;
  if (stored !== undefined && stored !== null) {
    if (stored === FLAGS_LAYOUT_V12) return FLAGS_V12;
    if (stored === FLAGS_LAYOUT_V13) return FLAGS_V13;
    throw new Error(`pool flagsLayout ${String(stored)}: no flag-word layout (0 = v12, 1 = v13)`);
  }
  const v = input?.storageVersion;
  if (isInt(v)) {
    if (v >= 5 && v <= 9) return FLAGS_V1;
    if (v === 12) return FLAGS_V12;
    if (v >= FLAGS_V13_FIRST_VERSION)
      throw new Error(
        `pool storageVersion ${v}: needs a served flagsLayout (v13 numbering is not inferable from the version)`,
      );
  }
  throw new Error(`pool storageVersion ${String(v)}: no flag-word layout`);
}

/** The bit set the layout carries, or undefined where the bit does not exist. */
type Bits = Record<string, number | undefined>;
const bitsOf = (layout: FlagsLayout): Bits => layout as unknown as Bits;

export interface DecodedFlags {
  raw: number;
  /** Any halt the layout defines (v1's `HALT_MASK` includes `HALT_ANCHOR`). */
  halted: boolean;
  /** v1 `HALT_ANCHOR_BIT`; null where the layout has no such bit (v12, v13). */
  anchorHalt: boolean | null;
  knee: boolean | null;
  swaps: boolean;
  /** Liability swaps. At v13 `SWAP` also opens liability swaps and the cross exit. */
  liabilitySwaps: boolean;
  flash: boolean;
  coop: boolean;
  exotic: boolean;
  /** Per-leg deposit gate (v1/v12); at v13 the gate is pool-wide — pass {@link PoolGates}. */
  depositGated: boolean | null;
  /** Per-leg swap gate (v1/v12); at v13 the gate is pool-wide — pass {@link PoolGates}. */
  swapGated: boolean | null;
  pegged: boolean;
  classRows: boolean | null;
  staleGrace: boolean | null;
  /** The depeg code packed in the word; null where the layout has no depeg field. */
  depegCode: number | null;
}

/**
 * v13's pool-wide `depositGated()` / `swapGated()`: the gates left the leg word for the pool. Supply
 * them from the pool's served state so {@link decodeFlags} can answer on a v13 word; absent = null
 * (unknown), never defaulted to false.
 */
export interface PoolGates {
  depositGated?: boolean | null;
  swapGated?: boolean | null;
}

/**
 * Decode a RAW leg flag word (`getAsset`/`getRiskFlags`) under the layout it was read in. Passing
 * the word and its layout together is what stops a word from one snapshot being read through the
 * other's bits. A back-served word is raw too: decode it with the pool's served `flagsLayout`
 * (`flagsLayoutOf`), never with a hard-coded generation.
 *
 * At v13 the per-leg gate bits no longer exist: `depositGated`/`swapGated` come from the pool-wide
 * `PoolGates` (pass the pool's served `depositGated()`/`swapGated()`); with no `gates` they are null.
 */
export function decodeFlags(word: number, layout: FlagsLayout, gates?: PoolGates): DecodedFlags {
  const b = bitsOf(layout);
  const v13 = layout === FLAGS_V13;
  const bit = (name: string): boolean | null => {
    const m = b[name];
    return m === undefined ? null : (word & m) !== 0;
  };
  const on = (name: string): boolean => {
    const m = b[name];
    return m !== undefined && (word & m) !== 0;
  };
  const depegMask = b.DEPEG_MASK;
  const depegShift = b.DEPEG_SHIFT;
  // v13 has no LIABILITY_SWAP bit: SWAP opens liability swaps and the cross exit in the same bit.
  const liabilityMask = b.LIABILITY_SWAP_ENABLED_BIT ?? b.SWAP_ENABLED_BIT;
  return {
    raw: word,
    halted: on('HALT_MASK'),
    anchorHalt: bit('HALT_ANCHOR_BIT'),
    knee: bit('KNEE_BIT'),
    swaps: on('SWAP_ENABLED_BIT'),
    liabilitySwaps: liabilityMask !== undefined && (word & liabilityMask) !== 0,
    flash: on('FLASH_ENABLED_BIT'),
    coop: on('COOP_ENABLED_BIT'),
    exotic: on('TOKEN_EXOTIC_BIT'),
    depositGated: v13 ? (gates?.depositGated ?? null) : bit('DEPOSIT_GATED_BIT'),
    swapGated: v13 ? (gates?.swapGated ?? null) : bit('SWAP_GATED_BIT'),
    pegged: on('PEGGED_BIT'),
    classRows: bit('CLASS_ROWS_BIT'),
    staleGrace: bit('STALE_GRACE_BIT'),
    depegCode:
      depegMask !== undefined && depegShift !== undefined
        ? (word & depegMask) >>> depegShift
        : null,
  };
}
