// GENERATED from dex-evm tools/consts.py (v12: 3b832825, FLAGS_V14: e3472d0f) by `bun scripts/gen-constants.ts`. Do not edit.

/**
 * Solidity enum ordinals and internal constants
 * @module @btr-protocol/sdk/abis
 *
 * solc keeps neither in the ABI, so neither can be fetched the way `POOL_ABI` is. dex-evm
 * publishes them from its own sources via `tools/consts.py`; this file is that output, typed.
 * `test/solidity-mirror.test.ts` re-parses the declaring `.sol` and fails on any divergence.
 */

/** Risk-op selector for `Admin.batchRiskOp`. */
export const BatchOp = {
  HALT: 0,
  UNHALT: 1,
} as const;
export type BatchOp = (typeof BatchOp)[keyof typeof BatchOp];

/** Second arg of `Admin.requestOp` / `execute` / `cancelOp`. Grouped by timelock tier, so a member added to a group SHIFTS every ordinal after it. */
export const OpType = {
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
} as const;
export type OpType = (typeof OpType)[keyof typeof OpType];

/** Subsystem tag carried by `Err.NotFound` / `Err.FeatureDisabled` and friends. Ordered by MEANING, so ordinals move when a member joins its group. */
export const Resource = {
  ASSET: 0,
  ORACLE: 1,
  FEED: 2,
  TREASURY: 3,
  GOVERNANCE: 4,
  SWAP: 5,
  LIABILITY_SWAP: 6,
  FLASH: 7,
  TRANSFER: 8,
} as const;
export type Resource = (typeof Resource)[keyof typeof Resource];

/** Key of `AccessControl.pendingRole` and of `queueRole`/`executeRole`/`cancelRole`. */
export const Role = {
  NONE: 0,
  FACTORY: 1,
  TREASURY: 2,
  OWNER: 3,
  RISK_STEWARD: 4,
  GUARDIAN: 5,
  GUARDIAN_REVOKE: 6,
  FLASH_BORROWER: 7,
} as const;
export type Role = (typeof Role)[keyof typeof Role];

/** Index into the packed `AccessControl.GOV_DELAYS()` word (3 x uint32 seconds). See `govDelays` in src/governance. */
export const Tier = {
  GOVERNANCE: 0,
  LISTING: 1,
  TUNING: 2,
} as const;
export type Tier = (typeof Tier)[keyof typeof Tier];

// `Asset.flags` / `RiskConfig.flags` bits and masks (PoolConstantsLib), v12 numbering (storageVersion <= 12).
/** @deprecated v12 numbering: valid on a storageVersion <= 12 word or a `canonicalFlags` fold only. A raw v14 word reads through `FLAGS_V14.COOP_ENABLED_BIT`. */
export const COOP_ENABLED_BIT = 2048;
/** @deprecated v12 numbering: valid on a storageVersion <= 12 word or a `canonicalFlags` fold only. A raw v14 word reads through `FLAGS_V14` (no v14 counterpart: gates are pool-wide, `swapGated()`/`depositGated()`). */
export const DEPOSIT_GATED_BIT = 512;
/** @deprecated v12 numbering: valid on a storageVersion <= 12 word or a `canonicalFlags` fold only. A raw v14 word reads through `FLAGS_V14.ENABLE_MASK`. */
export const ENABLE_MASK = 2160;
export const FEED_HALT_BIT = 1;
/** @deprecated v12 numbering: valid on a storageVersion <= 12 word or a `canonicalFlags` fold only. A raw v14 word reads through `FLAGS_V14.FLASH_ENABLED_BIT`. */
export const FLASH_ENABLED_BIT = 64;
/** @deprecated v12 numbering: valid on a storageVersion <= 12 word or a `canonicalFlags` fold only. A raw v14 word reads through `FLAGS_V14` (no v14 counterpart: gates are pool-wide, `swapGated()`/`depositGated()`). */
export const GATE_MASK = 1536;
export const HALT_BIT = 1;
export const HALT_MASK = 1;
export const HALT_SETTABLE_MASK = 1;
/** live PoolConfigLib 0x22169178… (POOLCONFIG_PIN) checks `flags & 0xfffffffe`: HOOK_PRE_OUTFLOW only; dex-evm 3b832825 source says 9. */
export const HOOK_FLAGS_MASK = 1;
export const HOOK_PRE_OUTFLOW = 1;
/** @deprecated v12 numbering: valid on a storageVersion <= 12 word or a `canonicalFlags` fold only. A raw v14 word reads through `FLAGS_V14.KNOWN_FLAGS_MASK`. */
export const KNOWN_FLAGS_MASK = 65535;
/** @deprecated v12 numbering: valid on a storageVersion <= 12 word or a `canonicalFlags` fold only. A raw v14 word reads through `FLAGS_V14` (no v14 counterpart: gates are pool-wide, `swapGated()`/`depositGated()`). */
export const LIABILITY_SWAP_ENABLED_BIT = 32;
/** @deprecated v12 numbering: valid on a storageVersion <= 12 word or a `canonicalFlags` fold only. A raw v14 word reads through `FLAGS_V14.PEGGED_BIT`. */
export const PEGGED_BIT = 8;
/** @deprecated v12 numbering: valid on a storageVersion <= 12 word or a `canonicalFlags` fold only. A raw v14 word reads through `FLAGS_V14.STALE_GRACE_BIT`. */
export const STALE_GRACE_BIT = 4;
/** @deprecated v12 numbering: valid on a storageVersion <= 12 word or a `canonicalFlags` fold only. A raw v14 word reads through `FLAGS_V14.SWAP_ENABLED_BIT`. */
export const SWAP_ENABLED_BIT = 16;
/** @deprecated v12 numbering: valid on a storageVersion <= 12 word or a `canonicalFlags` fold only. A raw v14 word reads through `FLAGS_V14` (no v14 counterpart: gates are pool-wide, `swapGated()`/`depositGated()`). */
export const SWAP_GATED_BIT = 1024;
/** @deprecated v12 numbering: valid on a storageVersion <= 12 word or a `canonicalFlags` fold only. A raw v14 word reads through `FLAGS_V14.TOKEN_EXOTIC_BIT`. */
export const TOKEN_EXOTIC_BIT = 256;

// Pool wire constants (PoolConstantsLib).
export const INDEX_REASON_DONATE = 0;
export const INDEX_REASON_FEE = 4;
export const INDEX_REASON_WRITEDOWN = 3;
export const INDEX_REASON_YIELD = 1;
export const MAX_CONFIDENCE_HALT_BPS = 1000;
export const MAX_DISPERSION_PBPS = 900000;
export const MIN_KAPPA_COV_BPS = 50;
export const MIN_KAPPA_COV_BPS_PEGGED = 2;
export const ORACLE_MODE_EXTERNAL = 0;
export const ORACLE_MODE_INTERNAL = 1;
export const QUOTE_UNIT_ANCHOR = 0;
export const QUOTE_UNIT_UOA = 1;

// Staleness (PricingLib).
export const MAX_STALE_GRACE_FLAGGED_SECS = 10;
export const MAX_STALE_GRACE_SECS = 3;
export const STALE_Z = 472;

// `AccessControl.perms` lanes (ConstantsLib). Bits 0-15 are the leg gate bits themselves (DEPOSIT_GATED, SWAP_GATED).
export const LANE_ARB_OP = 4096;
export const LANE_FLASH_BORROWER = 8192;
export const PERM_GUARDIAN = 131072;
export const PERM_RISK_STEWARD = 262144;

/** Packed `ConstantsLib` timelock schedules, seconds per `Tier`. */
export const GOV_DELAYS = {
  PROD_DELAYS: {
    GOVERNANCE: 604800,
    LISTING: 86400,
    TUNING: 3600,
  },
  TESTNET_DELAYS: {
    GOVERNANCE: 21600,
    LISTING: 7200,
    TUNING: 3600,
  },
} as const;

/**
 * Ops whose timelock key ignores `subject` (`Admin._keyOf` returns `_key(pool, opId)`). Every
 * other op keys on `(pool, opId, subject)`, so cancelling one with `subject = 0` computes a key
 * nothing was queued under and reverts `NoPending` instead of vetoing.
 */
export const POOL_SCOPED_OPS: readonly OpType[] = [
  OpType.UPDATE_TREASURY,
  OpType.UPDATE_FEES,
  OpType.UPDATE_POOL_ADMIN,
  OpType.UPDATE_SWAP_GATE,
];

/** Raw `Asset.flags` bits of a storageVersion-14 pool (`PoolConstantsLib` FLAGS_LAYOUT 1, dex-evm e3472d0f): 0 HALT, 1 SWAP_ENABLED, 2 FLASH_ENABLED, 3 COOP_ENABLED, 4 STALE_GRACE, 5 PEGGED, 6 TOKEN_EXOTIC, 7 CLASS_ROWS, 8 KNEE, 9-12 DEPEG code; pool-wide gates GATE_SWAPS 1, GATE_DEPOSITS 2. NOT the v12 numbering above. */
export const FLAGS_V14 = {
  CLASS_ROWS_BIT: 128,
  COOP_ENABLED_BIT: 8,
  DEPEG_MASK: 7680,
  DEPEG_SHIFT: 9,
  ENABLE_MASK: 14,
  FEED_HALT_BIT: 1,
  FLAGS_LAYOUT: 1,
  FLASH_ENABLED_BIT: 4,
  GATE_ALL: 3,
  GATE_DEPOSITS: 2,
  GATE_SWAPS: 1,
  HALT_BIT: 1,
  HALT_MASK: 1,
  HALT_SETTABLE_MASK: 1,
  HOOK_FLAGS_MASK: 1,
  HOOK_PRE_OUTFLOW: 1,
  KNEE_BIT: 256,
  KNOWN_FLAGS_MASK: 8191,
  LANE_COOP: 2048,
  LANE_DEPOSIT: 512,
  PEGGED_BIT: 32,
  STALE_GRACE_BIT: 16,
  SWAP_ENABLED_BIT: 2,
  TOKEN_EXOTIC_BIT: 64,
} as const;
/** @deprecated The flags layout is named for the pool that stores it: use `FLAGS_V14`. */
export const FLAGS_V13 = FLAGS_V14;
