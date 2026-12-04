/** `flagsLayoutOf` + `decodeFlags`: a word decodes only under the layout of the pool it came from.
 *
 *  Live words (api.btr.markets/v1/pools/state, storageVersion 12, the back's v12 numbering): USDC
 *  leg 6906 (pegged), CBBTC leg 2800 (volatile). The v13 words are built from the v13 bit values,
 *  not translated from v12, because v13 re-uses bit 9 for the depeg field and drops the v12
 *  liability/deposit-gate bits. */
import { describe, expect, test } from 'bun:test';
import {
  FLAGS_LAYOUT_V12,
  FLAGS_LAYOUT_V13,
  FLAGS_V1,
  FLAGS_V12,
  FLAGS_V13,
  FLAGS_V13_FIRST_VERSION,
  decodeFlags,
  flagsLayoutOf,
} from '../src/abis/flagsLayout';

const LIVE_STABLE_V12 = 6906;
const LIVE_VOLATILE_V12 = 2800;
const LIVE_V1 = 0x0601;

describe('flagsLayoutOf: the stored flagsLayout decides, storageVersion is the limited fallback', () => {
  test('flagsLayout 0 = v12, 1 = v13', () => {
    expect(flagsLayoutOf({ flagsLayout: FLAGS_LAYOUT_V12 })).toBe(FLAGS_V12);
    expect(flagsLayoutOf({ flagsLayout: FLAGS_LAYOUT_V13 })).toBe(FLAGS_V13);
  });

  test('the stored field wins over a conflicting storageVersion (a mid-upgrade snapshot)', () => {
    expect(flagsLayoutOf({ flagsLayout: 1, storageVersion: 12 })).toBe(FLAGS_V13);
    expect(flagsLayoutOf({ flagsLayout: 0, storageVersion: 13 })).toBe(FLAGS_V12);
  });

  test('without the stored field: 5..9 = v1, 12 = v12; >= 13 needs the stored byte', () => {
    for (const v of [5, 7, 9]) expect(flagsLayoutOf({ storageVersion: v })).toBe(FLAGS_V1);
    expect(flagsLayoutOf({ storageVersion: 12 })).toBe(FLAGS_V12);
    expect(FLAGS_V13_FIRST_VERSION).toBe(13);
    // The v13 numbering is not inferable from the version: an upgraded pool reads flagsLayout 0
    // until remapFlags, so a bare storageVersion >= 13 is refused (the back refuses it too).
    for (const v of [13, 14, 15]) {
      expect(() => flagsLayoutOf({ storageVersion: v })).toThrow('needs a served flagsLayout');
    }
    expect(() => flagsLayoutOf({ flagsLayout: null, storageVersion: 13 })).toThrow(
      'needs a served flagsLayout',
    );
    // ...but a served byte still selects v13 at any version >= 13.
    expect(flagsLayoutOf({ flagsLayout: FLAGS_LAYOUT_V13, storageVersion: 14 })).toBe(FLAGS_V13);
  });

  test('no silent v12 default: an unknown pair is refused', () => {
    expect(() => flagsLayoutOf()).toThrow('no flag-word layout');
    expect(() => flagsLayoutOf({})).toThrow('no flag-word layout');
    expect(() => flagsLayoutOf({ flagsLayout: null, storageVersion: null })).toThrow(
      'no flag-word layout',
    );
    // Retired / unknown storage generations (mirror storage.layoutOf).
    for (const v of [2, 3, 4, 10, 11]) {
      expect(() => flagsLayoutOf({ storageVersion: v })).toThrow('no flag-word layout');
    }
    expect(() => flagsLayoutOf({ storageVersion: Number.NaN })).toThrow('no flag-word layout');
    expect(() => flagsLayoutOf({ storageVersion: -12 })).toThrow('no flag-word layout');
    expect(() => flagsLayoutOf({ storageVersion: 12.5 })).toThrow('no flag-word layout');
  });

  test('an unknown stored flagsLayout is refused, never defaulted to v12', () => {
    expect(() => flagsLayoutOf({ flagsLayout: 2 })).toThrow('no flag-word layout');
    expect(() => flagsLayoutOf({ flagsLayout: Number.NaN, storageVersion: 12 })).toThrow(
      'no flag-word layout',
    );
  });
});

describe('the emitted layouts carry the right bits', () => {
  test('FLAGS_V12 includes CLASS_ROWS 128, KNEE 2, DEPEG 0xF000/12 and no FLAGS_LAYOUT', () => {
    expect(FLAGS_V12.CLASS_ROWS_BIT).toBe(128);
    expect(FLAGS_V12.KNEE_BIT).toBe(2);
    expect(FLAGS_V12.DEPEG_MASK).toBe(0xf000);
    expect(FLAGS_V12.DEPEG_SHIFT).toBe(12);
    expect('FLAGS_LAYOUT' in FLAGS_V12).toBe(false);
    expect(FLAGS_V12.PEGGED_BIT).toBe(8);
    expect(FLAGS_V12.COOP_ENABLED_BIT).toBe(2048);
    expect(FLAGS_V12.SWAP_ENABLED_BIT).toBe(16);
    expect(FLAGS_V12.LIABILITY_SWAP_ENABLED_BIT).toBe(32);
  });

  test('FLAGS_V13 has no FLAGS_LAYOUT and no per-leg liability/deposit gate bits', () => {
    expect('FLAGS_LAYOUT' in FLAGS_V13).toBe(false);
    expect('LIABILITY_SWAP_ENABLED_BIT' in FLAGS_V13).toBe(false);
    expect('DEPOSIT_GATED_BIT' in FLAGS_V13).toBe(false);
    expect(FLAGS_V13.PEGGED_BIT).toBe(32);
    expect(FLAGS_V13.COOP_ENABLED_BIT).toBe(8);
    expect(FLAGS_V13.SWAP_ENABLED_BIT).toBe(2);
    expect(FLAGS_V13.DEPEG_MASK).toBe(0x1e00);
    expect(FLAGS_V13.DEPEG_SHIFT).toBe(9);
    expect(FLAGS_V13.KNOWN_FLAGS_MASK).toBe(8191);
  });

  test('FLAGS_V1 has the anchor halt that v12 deleted', () => {
    expect(FLAGS_V1.HALT_ANCHOR_BIT).toBe(4);
    expect(FLAGS_V1.HALT_MASK).toBe(0b101);
    expect(FLAGS_V1.KNOWN_FLAGS_MASK).toBe(65397);
    expect('KNEE_BIT' in FLAGS_V1).toBe(false);
  });
});

describe('decodeFlags', () => {
  test('live v12 words: USDC 6906 is pegged, CBBTC 2800 is not', () => {
    const stable = decodeFlags(LIVE_STABLE_V12, FLAGS_V12);
    const volatile = decodeFlags(LIVE_VOLATILE_V12, FLAGS_V12);
    expect(stable.pegged).toBe(true);
    expect(stable.coop).toBe(true);
    expect(volatile.pegged).toBe(false);
    expect(volatile.coop).toBe(true);
    expect(volatile.swaps).toBe(true);
    expect(stable.anchorHalt).toBeNull();
    expect(stable.classRows).toBeTypeOf('boolean');
  });

  test('the same pegged and volatile legs under v13 bits decode the same way', () => {
    const stableV13 =
      FLAGS_V13.PEGGED_BIT | FLAGS_V13.SWAP_ENABLED_BIT | FLAGS_V13.COOP_ENABLED_BIT;
    const volatileV13 = FLAGS_V13.SWAP_ENABLED_BIT | FLAGS_V13.COOP_ENABLED_BIT;
    expect(decodeFlags(stableV13, FLAGS_V13).pegged).toBe(true);
    expect(decodeFlags(volatileV13, FLAGS_V13).pegged).toBe(false);
    expect(decodeFlags(volatileV13, FLAGS_V13).coop).toBe(true);
    expect(decodeFlags(volatileV13, FLAGS_V13).swaps).toBe(true);
    // v13 has no per-leg gates; with no pool-wide values they are unknown (null), never false.
    expect(decodeFlags(volatileV13, FLAGS_V13).depositGated).toBeNull();
    expect(decodeFlags(volatileV13, FLAGS_V13).swapGated).toBeNull();
  });

  test('v13 gates come from the pool-wide values, passed as input (not the word)', () => {
    const word = FLAGS_V13.SWAP_ENABLED_BIT | FLAGS_V13.COOP_ENABLED_BIT;
    const gated = decodeFlags(word, FLAGS_V13, { depositGated: true, swapGated: false });
    expect(gated.depositGated).toBe(true);
    expect(gated.swapGated).toBe(false);
    const open = decodeFlags(word, FLAGS_V13, { depositGated: false, swapGated: false });
    expect(open.depositGated).toBe(false);
    // A v13 word carrying the v12 per-leg gate bits must NOT read them as gates: those bits are
    // SWAP/GATE/depeg in v13. Only the pool-wide input answers the gate.
    const v12GateBits = (1 << 9) | (1 << 10);
    expect(decodeFlags(word | v12GateBits, FLAGS_V13).depositGated).toBeNull();
    // v12 ignores the pool-wide input: its gates live in the word.
    expect(decodeFlags(1 << 9, FLAGS_V12, { depositGated: false }).depositGated).toBe(true);
    expect(decodeFlags(0, FLAGS_V12, { depositGated: true }).depositGated).toBe(false);
  });

  test('v13: SWAP also opens liability swaps (no bit of its own)', () => {
    expect(decodeFlags(FLAGS_V13.SWAP_ENABLED_BIT, FLAGS_V13).liabilitySwaps).toBe(true);
    expect(decodeFlags(0, FLAGS_V13).liabilitySwaps).toBe(false);
  });

  test('gating matters: a v13 volatile word read as v12 looks pegged', () => {
    // COOP (8) under v13 is PEGGED (8) under v12. Reading by the wrong generation is the bug this
    // module exists to prevent.
    const volatileV13 = FLAGS_V13.SWAP_ENABLED_BIT | FLAGS_V13.COOP_ENABLED_BIT;
    expect(decodeFlags(volatileV13, FLAGS_V12).pegged).toBe(true);
    expect(decodeFlags(volatileV13, FLAGS_V13).pegged).toBe(false);
  });

  test('v1 live word 0x0601: halted, both leg gates, anchor clear', () => {
    const d = decodeFlags(LIVE_V1, FLAGS_V1);
    expect(d.halted).toBe(true);
    expect(d.anchorHalt).toBe(false);
    expect(d.depositGated).toBe(true);
    expect(d.swapGated).toBe(true);
    expect(d.swaps).toBe(false);
    expect(d.liabilitySwaps).toBe(false);
    expect(d.pegged).toBe(false);
    // v1 has no class-rows / knee / stale-grace word.
    expect(d.classRows).toBeNull();
    expect(d.knee).toBeNull();
    expect(d.staleGrace).toBeNull();
  });

  test('v1 anchor latch decodes as a halt; the same bit is not a halt on v12', () => {
    const latched = FLAGS_V1.HALT_ANCHOR_BIT;
    expect(decodeFlags(latched, FLAGS_V1).halted).toBe(true);
    expect(decodeFlags(latched, FLAGS_V1).anchorHalt).toBe(true);
    expect(decodeFlags(latched, FLAGS_V12).halted).toBe(false);
  });

  test('the depeg code decodes under each layout', () => {
    expect(decodeFlags(3 << 12, FLAGS_V12).depegCode).toBe(3);
    expect(decodeFlags(3 << 12, FLAGS_V1).depegCode).toBe(3);
    expect(decodeFlags(5 << 9, FLAGS_V13).depegCode).toBe(5);
  });
});
