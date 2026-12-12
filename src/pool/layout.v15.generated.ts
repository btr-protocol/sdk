// `PoolStorage` layout v15 (`Pool.storageVersion() == 15`, protocol v2.3; dex-evm feat/v15-o1-lp
// rebased on feat/v15-rc, `src/libraries/LayoutV14Lib.sol`). Hand-mirrored deltas over
// `layout.v14.generated.ts`: every v14 record word keeps its offsets (BOOK, DYN, KEY, TOKEN, cold
// C0..C3); v15 changes only what is listed here. `layout.v15.test.ts` derives the hashed roots.
//
//   POOL_HOT (slot 5): layoutTag is u8 at 112 (bits 120.. are ZACC); hotGateN, legCount,
//     curveCount, hotCurveTop, coldTop, profile and curveVer moved to POOL_COLD (slot 13).
//   Legs 64..127: record at S_HI + 32 + 4·(id − 64), cold record at S_COLD_HI + 4·(id − 64); leg id
//     = KEY u6 @21 | hi bit @254. Lanes 64..127: oracle lane = KEY oracleBits & 63 | hi bit @253,
//     MARKS_HI = S_HI (lane l − 64), LANE_CLS_HI slot 17, BUMP_LANES_HI = S_HI + 20.
//   TOKEN_INDEX (Monad): 256 u8 lanes (`legId + 1`), word w at page-0 slot IX_SLOTS[w], probe from
//     `token & 255`, at most P_MAX entries.
//   DYN bits 0..71: ρ (u63 mantissa | u8 exponent @63 | L0 tag @71), idx = ⌊L·m·2^e / 2^128⌋
//     (`LayoutV14Lib.idxOf`); with the L0 tag set the low 71 bits ARE idx.
//   C3 bits 88..255: impact floor + follow-on toll (D i24 @88 | tD u32 @112 | params u104 @144 |
//     AL u8 @248). C0 bits 176..: the toll's per-block arm size (U u24 @176 | block u32 @200).

/** `ColdAdmin.storageVersion()` / `LayoutV14Lib.LAYOUT_TAG_V15`. Both halves of detection. */
export const POOL_VERSION_V15 = 15;
export const LAYOUT_TAG_V15 = 15;

export const V15_LEG_LO = 64;
export const V15_LEG_MAX = 128;
export const V15_LANE_LO = 64;

/** `keccak256(text) >> 128 & ~127` of the hashed page roots (`S_HI`, `S_COLD_HI`). */
export const V15_HI_TEXT = 'btr.pool.v15.hi';
export const V15_COLD_HI_TEXT = 'btr.pool.v15.coldhi';
const S_HI = 0x9a07e80e0eb21be53bf4a1ce58fe1700n;
const S_COLD_HI = 0xd646bc93fa0cc8645aff8fff5a52d780n;

export const V15_SLOTS = {
  POOL_COLD: 13n,
  LANE_CLS_HI: 17n,
  BUMP_AT: 507n,
  BUMP_LANES: 508n,
  CLS_E: 509n,
  TOLL_CEIL: 510n,
  LIMITS: 511n,
  HI: S_HI,
  MARKS_HI: S_HI,
  BUMP_LANES_HI: S_HI + 20n,
  COLD_HI: S_COLD_HI,
} as const;

/** POOL_HOT fields whose box changed in v15: `[bitOffset, width]`. */
export const V15_POOL = {
  LAYOUT_TAG: [112, 8],
  ROUTE_DEV: [146, 6],
  ZACC_OFF: [159, 1],
  BUMP_HINT: [240, 16],
} as const;

/** POOL_COLD (slot 13): `[bitOffset, width]`. */
export const V15_POOL_COLD = {
  HOT_GATE_N: [0, 8],
  LEG_COUNT: [8, 8],
  CURVE_COUNT: [16, 8],
  HOT_CURVE_TOP: [24, 8],
  COLD_TOP: [32, 32],
  PROFILE: [64, 8],
  CURVE_VER: [72, 8],
  T_AUD: [112, 15],
  ROSTER_HI_OK: [127, 1],
} as const;

/** KEY bits added in v15. */
export const V15_KEY = { IMPACT: 252, LANE_HI: 253, LEG_ID_HI: 254 } as const;

/** DYN ρ word (bits 0..71). */
export const V15_RHO = { MASK: (1n << 72n) - 1n, L0: 1n << 71n } as const;

/** Monad TOKEN_INDEX words: page-0 slot of word w = j >> 5 (`LayoutV14Lib.IX_SLOTS`). */
export const V15_IX_SLOTS = [18n, 19n, 20n, 21n, 4n, 8n, 9n, 15n] as const;
export const V15_TOKEN_INDEX_LANES = 256;
/** `LayoutV14Lib.P_MAX`: the longest TOKEN_INDEX probe a listing may take. */
export const V15_P_MAX = 32;

/** `LayoutV14Lib.legBase(id)` on v15: ids 0..63 as v14 (`v14LegBase`), 64..127 on the hi page. */
export const v15HiLegBase = (id: number): bigint => S_HI + 32n + 4n * BigInt(id - V15_LEG_LO);
/** `LayoutV14Lib.coldRec(id)` for ids 64..127. */
export const v15HiColdRec = (id: number): bigint => S_COLD_HI + 4n * BigInt(id - V15_LEG_LO);
