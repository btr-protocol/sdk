import { describe, expect, test } from 'bun:test';
import {
  DEPOSIT_GATED_BIT,
  FLAGS_V13,
  KNOWN_FLAGS_MASK,
  LIABILITY_SWAP_ENABLED_BIT,
  PEGGED_BIT,
  STALE_GRACE_BIT,
  SWAP_ENABLED_BIT,
  SWAP_GATED_BIT,
} from '../abis/solidity.generated.js';
import { canonicalFlags, v12FlagsOfV13 } from './flags.js';
import { CLASS_ROWS_BIT, KNEE_BIT } from './storage.js';

const none = { swapGated: false, depositGated: false };
const all = { swapGated: true, depositGated: true };

describe('v12FlagsOfV13', () => {
  // front src/lib/poolVersion.test.ts:164-186
  test('a v13 word folds to the v12 numbering: enables, pegged, flash, coop, class rows, knee', () => {
    // v13: HALT | SWAP | FLASH | PEGGED = 1 | 2 | 4 | 32
    expect(v12FlagsOfV13(1 | 2 | 4 | 32, { swapGated: false, depositGated: true })).toBe(
      1 | 16 | 32 | 64 | 8 | 512,
    );
    // v13 COOP 8 -> 2048; CLASS_ROWS 128 -> 128; KNEE 256 -> 2; EXOTIC 64 -> 256
    expect(v12FlagsOfV13(8 | 128 | 256 | 64, none)).toBe(2048 | 128 | 2 | 256);
    // v13 STALE_GRACE 16 -> v12 4
    expect(v12FlagsOfV13(16, none)).toBe(4);
  });

  test('the depeg code moves from v13 bits 9..12 to v12 bits 12..15', () => {
    expect(v12FlagsOfV13(3 << 9, none)).toBe(3 << 12);
    expect(v12FlagsOfV13(0xf << 9, none)).toBe(0xf << 12);
  });

  test('the pool-wide gates land on the v12 gate bits (swap 1024, deposit 512)', () => {
    expect(v12FlagsOfV13(0, { swapGated: true, depositGated: false })).toBe(1024);
    expect(v12FlagsOfV13(0, { swapGated: false, depositGated: true })).toBe(512);
    // back flags.rs: v12_of_v13(0, true, true)
    expect(v12FlagsOfV13(0, all)).toBe(SWAP_GATED_BIT | DEPOSIT_GATED_BIT);
  });

  // back crates/common/src/flags.rs `the_v13_word_reads_back_as_the_v12_word_it_migrated_from`
  test('v13 constants land on their v12 bits', () => {
    expect(v12FlagsOfV13(FLAGS_V13.SWAP_ENABLED_BIT, none)).toBe(
      SWAP_ENABLED_BIT | LIABILITY_SWAP_ENABLED_BIT,
    );
    expect(v12FlagsOfV13(FLAGS_V13.HALT_MASK, none)).toBe(1);
    expect(v12FlagsOfV13(FLAGS_V13.PEGGED_BIT, none)).toBe(PEGGED_BIT);
    expect(v12FlagsOfV13(FLAGS_V13.KNEE_BIT, none)).toBe(KNEE_BIT);
    expect(v12FlagsOfV13(FLAGS_V13.CLASS_ROWS_BIT, none)).toBe(CLASS_ROWS_BIT);
    expect(v12FlagsOfV13(FLAGS_V13.STALE_GRACE_BIT, none)).toBe(STALE_GRACE_BIT);
  });

  test('every known v13 bit lands, and every known v12 bit is reached', () => {
    // Full v13 word + both gates = the whole v12 KNOWN_FLAGS_MASK (0xFFFF on the live v12 impl).
    expect(v12FlagsOfV13(FLAGS_V13.KNOWN_FLAGS_MASK, all)).toBe(KNOWN_FLAGS_MASK);
    // No bit outside the v13 KNOWN mask is read.
    expect(v12FlagsOfV13(~FLAGS_V13.KNOWN_FLAGS_MASK & 0xffff, none)).toBe(0);
  });

  // Live Monad core pool words (v12, `getRiskConfig`), as M2's `remapFlags` stores them in v13
  // numbering with the pool deposit gate closed (every leg carries DEPOSIT_GATED).
  test('live words read back after the v14 remap', () => {
    const gates = { swapGated: false, depositGated: true };
    // USDC 6906: SWAP+LIAB, FLASH, COOP, PEGGED, CLASS_ROWS, KNEE, depeg 1, DEPOSIT_GATED
    expect(v12FlagsOfV13(2 | 4 | 8 | 32 | 128 | 256 | (1 << 9), gates)).toBe(6906);
    // CBBTC 2800: SWAP+LIAB, FLASH, COOP, CLASS_ROWS, DEPOSIT_GATED
    expect(v12FlagsOfV13(2 | 4 | 8 | 128, gates)).toBe(2800);
  });
});

describe('canonicalFlags', () => {
  test('v12 passes through, v14 folds with gates, v14 without gates is unknown', () => {
    expect(canonicalFlags(2800, 12)).toBe(2800);
    expect(canonicalFlags(6906, 12, all)).toBe(6906);
    expect(canonicalFlags(1 | 2, 14, none)).toBe(1 | 16 | 32);
    expect(canonicalFlags(1 | 2, 14)).toBeUndefined();
    expect(canonicalFlags(0x601, 7)).toBe(0x601);
  });

  // front src/lib/poolVersion.ts `canonicalFlags`: every version below 14 passes through.
  test('versions below 14 pass through (v1 5..9, 12, and 0, 10, 11, 13 as the front does)', () => {
    for (const v of [0, 5, 6, 7, 8, 9, 10, 11, 12, 13])
      expect(canonicalFlags(0x601, v)).toBe(0x601);
  });

  test('a version above 14 is an unknown layout: undefined, with or without gates', () => {
    for (const v of [15, 16, 255]) {
      expect(canonicalFlags(0x601, v)).toBeUndefined();
      expect(canonicalFlags(0x601, v, all)).toBeUndefined();
    }
  });
});
