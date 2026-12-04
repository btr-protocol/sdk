/** `flagsLayout(storageVersion)`: the flag word decodes under the layout of the pool it came from.
 *
 *  Live words (api.btr.markets/v1/pools/state, storageVersion 12): USDC leg 6906 (pegged), CBBTC leg
 *  2800 (volatile). The v14 words below are built from the v14 bit values, not translated from v12,
 *  because v14 re-uses bit 9 for the depeg field and drops the v12 liability/deposit-gate bits. */
import { describe, expect, test } from 'bun:test';
import {
  FLAGS_LAYOUT_FIRST_VERSION,
  FLAGS_V12,
  FLAGS_V14,
  flagsLayout,
} from '../src/abis/flagsLayout';

const LIVE_STABLE_V12 = 6906;
const LIVE_VOLATILE_V12 = 2800;

describe('flagsLayout', () => {
  test('v12 pools (and absent or pre-14 versions) read the v12 layout', () => {
    for (const v of [undefined, 5, 7, 9, 12, 13]) expect(flagsLayout(v)).toBe(FLAGS_V12);
  });

  test('v14 and later read the v14 layout; the switch is at FLAGS_LAYOUT_FIRST_VERSION', () => {
    expect(FLAGS_LAYOUT_FIRST_VERSION).toBe(14);
    for (const v of [14, 15]) expect(flagsLayout(v)).toBe(FLAGS_V14);
  });

  test('a non-integer or negative version is not a v14 pool', () => {
    expect(flagsLayout(14.5)).toBe(FLAGS_V12);
    expect(flagsLayout(-14)).toBe(FLAGS_V12);
    expect(flagsLayout(Number.NaN)).toBe(FLAGS_V12);
  });

  test('v12 bit values match PoolConstantsLib at d4071972', () => {
    expect(FLAGS_V12.PEGGED_BIT).toBe(8);
    expect(FLAGS_V12.COOP_ENABLED_BIT).toBe(2048);
    expect(FLAGS_V12.SWAP_ENABLED_BIT).toBe(16);
    expect(FLAGS_V12.STALE_GRACE_BIT).toBe(4);
  });

  test('v14 bit values match PoolConstantsLib on main', () => {
    expect(FLAGS_V14.PEGGED_BIT).toBe(32);
    expect(FLAGS_V14.COOP_ENABLED_BIT).toBe(8);
    expect(FLAGS_V14.SWAP_ENABLED_BIT).toBe(2);
    expect(FLAGS_V14.STALE_GRACE_BIT).toBe(16);
    expect(FLAGS_V14.KNOWN_FLAGS_MASK).toBe(8191);
  });

  test('live v12 words decode: USDC 6906 is pegged, CBBTC 2800 is not', () => {
    const L = flagsLayout(12);
    expect((LIVE_STABLE_V12 & L.PEGGED_BIT) !== 0).toBe(true);
    expect((LIVE_VOLATILE_V12 & L.PEGGED_BIT) !== 0).toBe(false);
    expect((LIVE_STABLE_V12 & L.COOP_ENABLED_BIT) !== 0).toBe(true);
    expect((LIVE_VOLATILE_V12 & L.COOP_ENABLED_BIT) !== 0).toBe(true);
    expect((LIVE_VOLATILE_V12 & L.SWAP_ENABLED_BIT) !== 0).toBe(true);
  });

  test('the same pegged and volatile legs under v14 bits decode the same way', () => {
    const stableV14 = FLAGS_V14.PEGGED_BIT | FLAGS_V14.SWAP_ENABLED_BIT | FLAGS_V14.COOP_ENABLED_BIT;
    const volatileV14 = FLAGS_V14.SWAP_ENABLED_BIT | FLAGS_V14.COOP_ENABLED_BIT;
    const L = flagsLayout(14);
    expect((stableV14 & L.PEGGED_BIT) !== 0).toBe(true);
    expect((volatileV14 & L.PEGGED_BIT) !== 0).toBe(false);
    expect((stableV14 & L.COOP_ENABLED_BIT) !== 0).toBe(true);
    expect((volatileV14 & L.SWAP_ENABLED_BIT) !== 0).toBe(true);
  });

  test('gating matters: a v14 volatile word read as v12 looks pegged', () => {
    // COOP (8) under v14 is PEGGED (8) under v12. Reading by the wrong generation is the bug this
    // module exists to prevent.
    const volatileV14 = FLAGS_V14.SWAP_ENABLED_BIT | FLAGS_V14.COOP_ENABLED_BIT;
    expect((volatileV14 & flagsLayout(12).PEGGED_BIT) !== 0).toBe(true);
    expect((volatileV14 & flagsLayout(14).PEGGED_BIT) !== 0).toBe(false);
  });
});
