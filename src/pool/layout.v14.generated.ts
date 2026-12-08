// `PoolStorage` layout v14 (`Pool.storageVersion() == 14`, dex-evm e3472d0f
// `src/libraries/LayoutV14Lib.sol`, Design B). Hand-mirrored from that file (no generator): the
// Rust reference is `core/src/storage/v14_gen.rs`, generated from `layout/v14.{monad,standard}.json`
// and diffed in `tests/v14_layout.rs`. `storage.test.ts` pins every number here by hand and
// `layout.v14.test.ts` exercises the decoders.
//
// Page 0 (slots 0..127):
//   0 baseToken@0 | initialized@160 | flowCooldownSecs@176 | flagsLayout@240
//   1..3 wnative, treasury, factory | 4 `unlisted` map | 5 POOL_HOT | 6 STORE_AUTH | 7 TX_RESERVED
//   8,9 assetHooks, lpTokens | 10 poolAdmin | 11 reserved | 12 legs (enumeration) | 13 coop map
//   14,15 lpTag, lpSyms | 16 LANE_CLS | 17 classRisk | 18..21 TOKEN_INDEX | 22..37 MARKS
//   38..40 CLS_A/B/C | 41..44 HOT_GATE | 45..92 hot legs 0..11 (4 words each) | 93..125 hot curves
//   127 impl copy (PoolProxy)
// Page 1 128..255 legs 12..43 | page 2 256..335 legs 44..63, 336..383 cold curve blobs |
// page 3 384..511 store page | pages 4-5 512..767 cold leg records | 768.. cold area.
//
// Leg record (slot `legBase(id) + w`): W0 BOOK, W1 DYN, W2 KEY (Monad profile; the Standard
// profile puts KEY at `keccak256(abi.encode(token, KEY_ROOT))`), W3 TOKEN. `coldRec(id)+w` holds
// C0 anchor|curveId, C1 treasury|lastLaibility, C2 exit freeze, C3 maxLiabWeight|idxT.
//
// Flags: v14 stores `Asset.flags` in the v13 numbering (`FLAGS_V13` in abis/solidity.generated.ts,
// generated from the same dex-evm commit): HALT 0, SWAP 1, FLASH 2, COOP 3, STALE_GRACE 4, PEGGED 5,
// TOKEN_EXOTIC 6, CLASS_ROWS 7, KNEE 8, DEPEG 9..12. The per-leg deposit/swap gates of v12 are gone;
// v14 closes them pool-wide in the POOL word (GATE_SWAPS 1, GATE_DEPOSITS 2, a set bit = closed).

/** `LayoutV14Lib.STORAGE_VERSION` / `LAYOUT_TAG`. The tag is the fail-closed half of detection. */
export const POOL_VERSION_V14 = 14;
export const LAYOUT_TAG_V14 = 14;

/** `LayoutV14Lib.CHAIN_PRICING`: 0 = Monad (KEY beside BOOK), 1 = Standard (KEY at KEY_ROOT). */
export const PROFILE_MONAD = 0;
export const PROFILE_STANDARD = 1;

/** `LayoutV14Lib.LEG_TIERS` (`legBase`): ids below each bound sit in the next region. */
export const V14_LEG_TIERS = [12, 44, 64] as const;
export const V14_LEG_MAX = 64;
export const V14_CURVE_MAX = 48;
/** `LayoutV14Lib.ROOT` / `ROOT7`: `anchorLeg` API value 0xFF, stored as 0x7F. */
export const V14_ANCHOR_ROOT = 0xff;
export const V14_ANCHOR_ROOT7 = 0x7f;

/** Absolute page-0 / page-3 / cold-record slots (`LayoutV14Lib`). */
export const V14_SLOTS = {
  SLOT0: 0n,
  WNATIVE: 1n,
  TREASURY: 2n,
  FACTORY: 3n,
  UNLISTED: 4n,
  POOL_HOT: 5n,
  STORE_AUTH: 6n,
  TX_RESERVED: 7n,
  LEGS: 12n,
  COOP_MAP: 13n,
  LANE_CLS: 16n,
  CLASS_RISK: 17n,
  TOKEN_INDEX: 18n,
  MARKS: 22n,
  CLS_A: 38n,
  CLS_B: 39n,
  CLS_C: 40n,
  HOT_GATE: 41n,
  HOT_LEGS: 45n,
  HOT_CURVES: 93n,
  HOT_CURVES_END: 126n,
  IMPL_COPY: 127n,
  WARM_A: 128n,
  WARM_B: 256n,
  COLD_CURVES: 336n,
  COLD_CURVES_END: 384n,
  SIGNERS: 384n,
  RELAYERS: 400n,
  META: 416n,
  PREV: 417n,
  STORE_QUEUE: 418n,
  SWAP_GATE: 432n,
  CURVE_INDEX: 496n,
  COLD_REC: 512n,
  COLD_AREA: 768n,
} as const;

/** `layout.v14.*.json` field boxes: `[bitOffset, width]`. */
export const V14_BOOK = {
  RESERVES: [0, 128],
  LIABILITIES: [128, 128],
} as const;
export const V14_DYN = {
  LIQUIDITY_INDEX_WAD: [0, 72],
  EXP_AT: [72, 32],
  EXP_HW_CODE: [104, 24],
  MIN_LIQ_CODE: [128, 24],
  INVESTED: [152, 104],
} as const;
export const V14_KEY = {
  FLAGS: [0, 16],
  DECIMALS: [16, 5],
  LEG_ID: [21, 6],
  ORACLE_BITS: [27, 8],
  MIN_FEE_PBPS: [35, 16],
  VEGA_BPS: [51, 16],
  MIN_DISPERSION_PBPS: [67, 20],
  COV_BITS: [87, 32],
  KNEE_BITS: [119, 16],
  CURVE_REF: [135, 7],
  ANCHOR_LEG: [142, 7],
  CLS_AB: [149, 47],
  GRACE: [196, 3],
  FLAGGED_GRACE: [199, 4],
  Z: [203, 12],
  CONF_MUL: [215, 8],
  FINE: [223, 1],
  CLS_EPOCH: [224, 7],
  HOOKED: [231, 1],
  GRACE_CODE: [232, 10],
  FLAGGED_GRACE_CODE: [242, 10],
} as const;
export const V14_TOKEN = {
  TOKEN: [0, 160],
  FAMILY: [160, 8],
  DEFAULT_ROW: [168, 32],
  COOP_DISC_BPS: [200, 16],
  COOP_REBATE_BPS: [216, 16],
  DEPOSIT_CAP_CODE: [232, 16],
  DEAD_SEED_POW10: [248, 8],
} as const;
export const V14_POOL = {
  CLOSED_GATES: [0, 8],
  HALT: [8, 8],
  HOT_GATE_N: [16, 8],
  LEG_COUNT: [24, 8],
  CURVE_COUNT: [32, 8],
  HOT_CURVE_TOP: [40, 8],
  COLD_TOP: [48, 32],
  MARK_EPOCH: [80, 32],
  LAYOUT_TAG: [112, 32],
  OPEN: [144, 1],
  CLS_EPOCH: [152, 7],
  PROTO_SHARE_PCT: [160, 8],
  LAST_GOOD_CWAD9: [168, 40],
  BASE_ID: [208, 8],
  CURVE_VER: [216, 8],
  PROFILE: [224, 8],
  LEG_EPOCH: [232, 8],
} as const;
/** Cold record word index (from `coldRec(id)`) plus `[bitOffset, width]`. */
export const V14_COLD = {
  ANCHOR: [0, 0, 160],
  CURVE_ID: [0, 160, 16],
  TREASURY_SHARES: [1, 0, 128],
  L_LAST: [1, 128, 128],
  GAP0: [2, 0, 96],
  FACE0: [2, 96, 128],
  MAX_LIAB_WEIGHT_BPS: [3, 0, 16],
  IDX_T: [3, 16, 72],
} as const;

/** `LayoutV14Lib`: `legBase(id)` — the BOOK slot; DYN +1, KEY +2 (Monad), TOKEN +3. */
export function v14LegBase(id: number): bigint | null {
  if (!Number.isInteger(id) || id < 0) return null;
  const [hot, warm, max] = V14_LEG_TIERS;
  if (id < hot) return V14_SLOTS.HOT_LEGS + 4n * BigInt(id);
  if (id < warm) return V14_SLOTS.WARM_A + 4n * BigInt(id - hot);
  if (id < max) return V14_SLOTS.WARM_B + 4n * BigInt(id - warm);
  return null;
}

/** `LayoutV14Lib.coldRec(id)`. */
export function v14ColdRec(id: number): bigint | null {
  if (!Number.isInteger(id) || id < 0 || id >= V14_LEG_MAX) return null;
  return V14_SLOTS.COLD_REC + 4n * BigInt(id);
}

/** `LayoutV14Lib.KEY_ROOT = keccak256("btr.pool.v14.key") - 1` (Standard profile). */
export const V14_KEY_ROOT_TEXT = 'btr.pool.v14.key';

/** v14 `Asset.flags` bits (the v13 numbering, `FLAGS_V13` in abis/solidity.generated.ts). */
export const V14_FLAGS = {
  HALT_BIT: 1 << 0,
  SWAP_ENABLED_BIT: 1 << 1,
  FLASH_ENABLED_BIT: 1 << 2,
  COOP_ENABLED_BIT: 1 << 3,
  STALE_GRACE_BIT: 1 << 4,
  PEGGED_BIT: 1 << 5,
  TOKEN_EXOTIC_BIT: 1 << 6,
  CLASS_ROWS_BIT: 1 << 7,
  KNEE_BIT: 1 << 8,
  DEPEG_SHIFT: 9,
  DEPEG_MASK: 0x1e00,
} as const;

/** `PoolConstantsLib.GATE_*`: a set bit in `openGates` is OPEN; POOL stores `~openGates`. */
export const V14_GATE_SWAPS = 1;
export const V14_GATE_DEPOSITS = 2;

/** `LayoutV14Lib`: page-3 curve index lane `j` → `curveId | slot << 16` (8 words, 8 lanes each). */
export const V14_CURVE_INDEX_LANES = 64;
/** `TOKEN_INDEX`: 128 u8 entries `id + 1`, probe from `uint160(token) & 127`. */
export const V14_TOKEN_INDEX_LANES = 128;

/**
 * `IPool.OpType` of dex-evm e3472d0f, the admin op a v14 pool executes. Ordinals 0..16 equal the
 * v12 `OpType` (`abis/solidity.generated.ts`, pinned to 3b832825, which predates the v14 members);
 * 17..22 are appended in v14. Ordinals are indexer wire format: never renumber.
 * `test/v14-optype.test.ts` pins every member to `src/interfaces/IPool.sol` of the v13 sibling.
 */
export const OpTypeV14 = {
  NONE: 0,
  MIGRATE_BASE_TOKEN: 1,
  UPDATE_ANCHOR: 2,
  UPDATE_TREASURY: 3,
  UPDATE_HOOK: 4,
  ADD_ASSET: 5,
  UPDATE_RISK: 6,
  UPDATE_FEES: 7,
  UPDATE_PROFILE: 8,
  UPDATE_CURVE: 9,
  UPDATE_ASSET_PARAMS: 10,
  SWEEP: 11,
  BACKFILL_LEGS: 12,
  UPDATE_POOL_ADMIN: 13,
  UPDATE_CLASS_RISK: 14,
  UPDATE_SWAP_GATE: 15,
  UPDATE_FEE_FLOOR: 16,
  OPEN_GATES: 17,
  UPDATE_FENCES: 18,
  RETIER: 19,
  UPDATE_HOT_GATE: 20,
  UPDATE_CLASS_PARAMS: 21,
  UPDATE_LEG_GRACE: 22,
} as const;
export type OpTypeV14 = (typeof OpTypeV14)[keyof typeof OpTypeV14];
