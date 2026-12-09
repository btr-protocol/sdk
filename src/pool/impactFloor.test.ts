import { describe, expect, test } from 'bun:test';
import vectors from '../../test/fixtures/impact-vectors-v15.json';
import {
  C3_IMP_P,
  C3_IMP_TD,
  IMPACT_Q,
  impactEdgeOut,
  impactParams,
  impactStep,
  swapBumpAdj,
} from './impactFloor.js';

const big = (s: string): bigint => BigInt(s);

describe('ImpactFloorLib.step vectors (dex-evm test/v15/ImpactFloorVectors.sol)', () => {
  test('fixture carries all 32 contract rows', () => {
    expect(vectors.rows.length).toBe(32);
  });
  for (const r of vectors.rows) {
    test(r.name, () => {
      const out = impactStep(
        big(r.px),
        big(r.mark),
        big(r.vol),
        big(r.s0),
        big(r.c3),
        big(r.obs),
        r.selling === '1',
        big(r.now),
      );
      expect(out.px).toBe(big(r.px1));
      expect(out.c3).toBe(big(r.c3n));
    });
  }
});

/** The replay seed (A 1000, LAM 40, CAP 5, H 2, DZ 20000) plus swap bump SB/SW, D 0, tD `td`. */
const c3Of = (td: bigint, sb = 0n, sw = 0n): bigint =>
  ((1000n |
    (40n << 16n) |
    (5n << 24n) |
    (2n << 32n) |
    (20_000n << 40n) |
    (sb << 64n) |
    (sw << 72n)) <<
    C3_IMP_P) |
  (td << C3_IMP_TD);
const MARK = 3000n * 10n ** 18n;
const BOOK = (1000n * 10n ** 18n) | ((1000n * 10n ** 18n) << 128n); // R = L = 1000
const NOW = 1_765_000_000n;

describe('params decode', () => {
  test('replay seed', () => {
    expect(impactParams(c3Of(0n, 10n, 5n))).toEqual({
      a: 1000,
      lam: 40,
      cap: 5,
      h: 2,
      dz: 20_000,
      sb: 10,
      sw: 5,
    });
  });
});

// Swap-armed bump (SWAP-BUMP-SPEC, D-047): pending the contract. SB/SW = 0 (every C3 the current
// contract writes) is the vector set above; these pin the spec formula on top of it.
describe('swap-armed bump (spec, pending contract)', () => {
  // u = 1% of L: inside DZ 2% from rest, so the floor itself is 0 and the bump is the whole move
  const vol = 10n * 10n ** 18n;
  test('SB = 0 or SW = 0: no bump, price untouched inside the dead zone', () => {
    for (const c3 of [c3Of(NOW - 1n), c3Of(NOW - 1n, 10n, 0n), c3Of(NOW - 1n, 0n, 5n)]) {
      expect(impactStep(MARK, MARK, vol, BOOK, c3, NOW, true, NOW).px).toBe(MARK);
    }
  });
  test('linear over SW from the previous swap (tD), both sides, ceil', () => {
    const sw = 5n;
    for (let dt = 0n; dt <= 6n; dt++) {
      const c3 = c3Of(NOW - dt, 10n, sw);
      const adjB = dt < sw ? (MARK * 10n * (sw - dt) + sw * 10_000n - 1n) / (sw * 10_000n) : 0n;
      expect(swapBumpAdj(MARK, c3, NOW)).toBe(adjB);
      expect(impactStep(MARK, MARK, vol, BOOK, c3, NOW, true, NOW).px).toBe(MARK - adjB);
      expect(impactStep(MARK, MARK, vol, BOOK, c3, NOW, false, NOW).px).toBe(MARK + adjB);
    }
    // dt 0: the full 10 bp
    expect(swapBumpAdj(MARK, c3Of(NOW, 10n, sw), NOW)).toBe((MARK * 10n) / 10_000n);
  });
  test('never armed (tD 0), dust (u = 0) and disarmed (A = 0) legs pay nothing', () => {
    expect(swapBumpAdj(MARK, c3Of(0n, 10n, 5n), NOW)).toBe(0n);
    const dust = impactStep(MARK, MARK, 1n, BOOK, c3Of(NOW, 10n, 5n), NOW, true, NOW);
    expect(dust.px).toBe(MARK);
    const disarmed = c3Of(NOW, 10n, 5n) & ~(0xffffn << C3_IMP_P);
    expect(impactStep(MARK, MARK, vol, BOOK, disarmed, NOW, true, NOW).px).toBe(MARK);
  });
  test('floor + bump sum, capped at 90% of mark together', () => {
    const big3 = 300n * 10n ** 18n; // u = 30%: a real floor
    const noBump = impactStep(MARK, MARK, big3, BOOK, c3Of(NOW - 1n), NOW, true, NOW).px;
    const withBump = impactStep(MARK, MARK, big3, BOOK, c3Of(NOW - 1n, 10n, 5n), NOW, true, NOW).px;
    expect(noBump - withBump).toBe(swapBumpAdj(MARK, c3Of(NOW - 1n, 10n, 5n), NOW));
    // past the setter fence on purpose (A 5000, LAM 100, CAP 15): the cap still binds the sum
    const steep =
      ((5000n | (100n << 16n) | (15n << 24n) | (50n << 64n) | (15n << 72n)) << C3_IMP_P) |
      (NOW << C3_IMP_TD);
    const all = impactStep(MARK, MARK, 10n ** 30n, BOOK, steep, NOW - 15n, true, NOW);
    expect(all.px).toBe(MARK - (MARK * 900_000n) / IMPACT_Q);
  });
  test('state write is the floor law: D moves by u, tD = now', () => {
    const r = impactStep(MARK, MARK, vol, BOOK, c3Of(NOW - 3n, 10n, 5n), NOW, false, NOW);
    expect((r.c3 >> C3_IMP_TD) & 0xffffffffn).toBe(NOW);
    expect((r.c3 >> 88n) & 0xffffffn).toBe(10_000n);
  });
});

test('edge out at the floored price (lift 1)', () => {
  expect(impactEdgeOut(2n * 10n ** 18n, MARK, true)).toBe(6000n * 10n ** 18n);
  expect(impactEdgeOut(6000n * 10n ** 18n, MARK, false)).toBe(2n * 10n ** 18n);
});
