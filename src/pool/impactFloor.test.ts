import { describe, expect, test } from 'bun:test';
import vectors from '../../test/fixtures/impact-vectors-v15.json';
import * as SF from './impactFloor.js';
import {
  C3_IMP_AL,
  C3_IMP_D,
  C3_IMP_P,
  C3_IMP_TD,
  IMPACT_Q,
  impactBump,
  impactDisp,
  impactEdgeOut,
  impactParams,
  impactStep,
  swapBumpAdj,
} from './impactFloor.js';

const big = (s: string): bigint => BigInt(s);

type Row = (typeof vectors.rows)[number];
type BumpRow = (typeof vectors.bump)[number];

/** `ImpactFloorLib.step` on a fixture row: every input from the row, disp included. */
const runRow = (r: Row | BumpRow, coop = false) =>
  impactStep(
    big(r.px),
    big(r.mark),
    big(r.vol),
    big(r.s0),
    big(r.c3),
    big(r.obs),
    big(r.disp),
    r.selling,
    big(r.now),
    coop,
  );

describe('ImpactFloorLib.step vectors (dex-evm test/v15/ImpactFloorVectors.sol)', () => {
  test('fixture carries all 44 contract rows, swap-bump rows among them', () => {
    expect(vectors.rows.length).toBe(44);
    expect(vectors.rows.some((r) => ((big(r.c3) >> (C3_IMP_P + 64n)) & 0xffn) !== 0n)).toBe(true);
  });
  for (const r of vectors.rows) {
    test(r.name, () => {
      const out = runRow(r);
      expect(out.px).toBe(big(r.px1));
      expect(out.c3).toBe(big(r.c3n));
    });
  }
});

describe('swap-bump vectors (ImpactFloorLib.step under forge/Solar, disp and coop)', () => {
  test('fixture carries the generated rows', () => {
    expect(vectors.bump.length).toBe(41);
  });
  for (const r of vectors.bump) {
    test(r.name, () => {
      const out = runRow(r, r.coop);
      expect(out.px).toBe(big(r.px1));
      expect(out.c3).toBe(big(r.c3n));
    });
  }
});

/** Seed A 1000, LAM 40, CAP 5, H 2, DZ 20000, then KB/SW/UA; D `d` ppm at tD `td`, arm lag `al`. */
const c3Of = (td: bigint, kb = 25n, sw = 5n, ua = 1000n, d = 0n, al = 0n): bigint =>
  ((1000n |
    (40n << 16n) |
    (5n << 24n) |
    (2n << 32n) |
    (20_000n << 40n) |
    (kb << 64n) |
    (sw << 72n) |
    (ua << 80n)) <<
    C3_IMP_P) |
  (BigInt.asUintN(24, d) << C3_IMP_D) |
  (td << C3_IMP_TD) |
  (al << C3_IMP_AL);
const E18 = 10n ** 18n;
const MARK = 3000n * E18;
const BOOK = (1000n * E18) | ((1000n * E18) << 128n); // R = L = 1000: u ppm = vol / 1e15
const NOW = 1_765_000_000n;
/** WETH at the owner cluster: σ 6912 pbps, vega 500 bps, minDisp 1 pbps → 346 pbps (3.46 bp). */
const DISP = impactDisp(6912n, 500n, 1n);
const ppm = (u: bigint): bigint => u * 10n ** 15n;
const alOf = (c3: bigint): bigint => (c3 >> C3_IMP_AL) & 0xffn;
const dOf = (c3: bigint): bigint => BigInt.asIntN(24, (c3 >> C3_IMP_D) & 0xffffffn);
/** ⌈mark·kB·disp·(SW − dt) / (SW·20·1e6)⌉ */
const bumpOf = (mark: bigint, kb: bigint, disp: bigint, dt: bigint, sw = 5n): bigint => {
  const num = mark * kb * disp * (sw - dt);
  const den = sw * 20n * IMPACT_Q;
  return (num + den - 1n) / den;
};
/** One swap at `now` on `c3`; returns what it paid on top of `px` = mark and the C3 after. */
const swap = (c3: bigint, u: bigint, selling: boolean, now = NOW, disp = DISP, coop = false) => {
  const r = impactStep(MARK, MARK, ppm(u), BOOK, c3, now, disp, selling, now, coop);
  return { paid: selling ? MARK - r.px : r.px - MARK, c3: r.c3 };
};

describe('disp_live', () => {
  test('minDisp + σ·vega / 1e4, floored, capped at MAXD', () => {
    expect(DISP).toBe(346n);
    expect(impactDisp(0n, 500n, 2172n)).toBe(2172n);
    expect(impactDisp(10n ** 9n, 10_000n, 0n)).toBe(900_000n);
  });
});

describe('D-057: arm on the carried displacement |D′| ≥ UA', () => {
  test('split clip: sub-UA slices accumulate D, arm at the crossing, later slices pay', () => {
    // 600 ppm slices < UA (the u-gate never armed them), inside DZ (no floor), same second
    const s1 = swap(c3Of(NOW - 100n), 600n, false);
    expect([s1.paid, alOf(s1.c3), dOf(s1.c3)]).toEqual([0n, 0n, 600n]);
    const s2 = swap(s1.c3, 600n, false);
    expect([s2.paid, alOf(s2.c3)]).toEqual([0n, 1n]); // own arm free
    const s3 = swap(s2.c3, 600n, false);
    expect([s3.paid, alOf(s3.c3)]).toEqual([bumpOf(MARK, 25n, DISP, 0n), 1n]);
  });
  test('split across seconds: D decays (H 2 s) but still crosses UA', () => {
    const s1 = swap(c3Of(NOW - 100n), 600n, false, NOW);
    const s2 = swap(s1.c3, 600n, false, NOW + 1n); // 600 → 450, D′ 1050
    expect([dOf(s2.c3), alOf(s2.c3)]).toEqual([1050n, 1n]);
    const s3 = swap(s2.c3, 100n, true, NOW + 2n); // either side pays
    expect(s3.paid).toBe(bumpOf(MARK, 25n, DISP, 1n));
  });
  test('netting: opposite flow brings |D′| below UA, no arm', () => {
    const buy = swap(c3Of(NOW - 100n), 800n, false);
    const sell = swap(buy.c3, 800n, true);
    expect([dOf(sell.c3), alOf(sell.c3), sell.paid]).toEqual([0n, 0n, 0n]);
    // a restoring swap of u ≥ UA (old u-gate armed it) ends at |D′| 600: no arm
    const r = swap(c3Of(NOW, 25n, 5n, 1000n, 900n), 1500n, true);
    expect([dOf(r.c3), alOf(r.c3)]).toEqual([-600n, 0n]);
  });
  test('decay: organic noise fades before it can arm', () => {
    const stale = swap(c3Of(NOW - 4n, 25n, 5n, 1000n, 900n), 700n, false); // 900 → 225, D′ 925
    expect([dOf(stale.c3), alOf(stale.c3)]).toEqual([925n, 0n]);
    const fresh = swap(c3Of(NOW, 25n, 5n, 1000n, 900n), 700n, false); // D′ 1600
    expect(alOf(fresh.c3)).toBe(1n);
  });
  test('u floored to 0 neither pays nor arms', () => {
    const c3 = c3Of(NOW, 25n, 5n, 1000n, 5000n, 1n);
    expect(impactStep(MARK, MARK, 0n, BOOK, c3, NOW, DISP, false, NOW)).toEqual({
      px: MARK,
      c3,
    });
  });
});

describe('D-058: adjB = mark·kB·disp_live·(1 − dt/SW), kB in 0.05×', () => {
  test('linear decay over SW, arm carried then dropped', () => {
    for (let dt = 0n; dt < 7n; dt++) {
      // armed at NOW − dt (AL 1 at tD = NOW − dt), sub-UA sell inside DZ
      const s = swap(c3Of(NOW - dt, 25n, 5n, 1000n, 0n, 1n), 100n, true);
      expect(s.paid).toBe(dt < 5n ? bumpOf(MARK, 25n, DISP, dt) : 0n);
      expect(alOf(s.c3)).toBe(dt < 5n ? dt + 1n : 0n);
    }
  });
  test('same second pays kB·disp in full: 1.25 × 3.46 bp = 4.325 bp', () => {
    const s = swap(c3Of(NOW, 25n, 5n, 1000n, 0n, 1n), 100n, false);
    expect(s.paid).toBe(bumpOf(MARK, 25n, DISP, 0n));
    expect(s.paid).toBe((MARK * 4325n) / 10_000_000n);
  });
  test('scales with disp_live and kB; disp 0 or kB 0 pays none', () => {
    const armed = (kb: bigint) => c3Of(NOW, kb, 5n, 1000n, 0n, 1n);
    const at = (kb: bigint, disp: bigint) => swap(armed(kb), 100n, false, NOW, disp).paid;
    expect(at(25n, 2n * DISP)).toBe(2n * at(25n, DISP));
    expect(at(50n, DISP)).toBe(2n * at(25n, DISP));
    expect(at(25n, 0n)).toBe(0n);
    const off = swap(armed(0n), 5000n, false);
    expect([off.paid, alOf(off.c3)]).toEqual([0n, 0n]); // kB 0: no bump, AL cleared
  });
  test('summed with the floor, capped at mark·MAXD', () => {
    const r = swap(c3Of(NOW, 100n, 15n, 0n, 0n, 1n), 100n, true, NOW, 900_000n);
    expect(r.paid).toBe((MARK * 900_000n) / IMPACT_Q);
    // floor + bump on a 30% buy 1 s after an arm = floor-only twin + bump
    const withB = swap(c3Of(NOW - 1n, 25n, 5n, 1000n, 0n, 1n), 300_000n, false);
    const floorOnly = swap(c3Of(NOW - 1n, 0n, 0n, 1000n, 0n, 1n), 300_000n, false);
    expect(floorOnly.paid > 0n).toBe(true);
    expect(withB.paid - floorOnly.paid).toBe(bumpOf(MARK, 25n, DISP, 1n));
  });
  test('owner cluster 12-10 (7 WETH buys, one second): slice 1 arms, 2..7 pay kB·disp', () => {
    const mark = 145_330n * 10n ** 16n; // 1453.30
    const n = (16_786n * E18 * E18) / mark; // max(R, L) $16,786 in ETH wei
    const s0 = n | (n << 128n);
    const usd = [40_000n, 57_206n, 2_381n, 57_228n, 10_000n, 14_882n, 20_000n]; // cents
    let on = c3Of(NOW - 100n);
    let off = c3Of(NOW - 100n, 0n, 0n);
    const paid: bigint[] = [];
    for (const c of usd) {
      const vol = (c * E18 * E18) / (100n * mark);
      const a = impactStep(mark, mark, vol, s0, on, NOW, DISP, false, NOW);
      const b = impactStep(mark, mark, vol, s0, off, NOW, DISP, false, NOW);
      paid.push(a.px - b.px);
      on = a.c3;
      off = b.c3;
    }
    expect(paid).toEqual([0n, ...Array(6).fill(bumpOf(mark, 25n, DISP, 0n))]);
  });
});

describe('coop fills', () => {
  test('pay no bump, carry the arm, and arm on |D′| ≥ UA', () => {
    const c = swap(c3Of(NOW - 1n, 25n, 5n, 1000n, 0n, 1n), 100n, true, NOW, DISP, true);
    expect([c.paid, alOf(c.c3)]).toEqual([0n, 2n]);
    const arm = swap(c3Of(NOW - 100n), 2000n, false, NOW, DISP, true);
    expect([arm.paid, alOf(arm.c3)]).toEqual([0n, 1n]);
    expect(swap(arm.c3, 100n, false).paid).toBe(bumpOf(MARK, 25n, DISP, 0n)); // next public pays
  });
});

describe('params and helpers', () => {
  test('params decode: KB in the SB slot', () => {
    expect(impactParams(c3Of(0n, 25n, 5n, 1000n))).toEqual({
      a: 1000,
      lam: 40,
      cap: 5,
      h: 2,
      dz: 20_000,
      kb: 25,
      sw: 5,
      ua: 1000,
    });
  });
  test('swapBumpAdj reads the arm (AL), not tD, and is 0 on a disarmed leg', () => {
    const p = c3Of(NOW - 2n);
    expect(swapBumpAdj(MARK, p, NOW, DISP)).toBe(0n); // AL 0: never armed
    const armed = p | (3n << C3_IMP_AL); // tA = tD − 2 = NOW − 4
    expect(swapBumpAdj(MARK, armed, NOW, DISP)).toBe(bumpOf(MARK, 25n, DISP, 4n));
    expect(swapBumpAdj(MARK, armed & ~(0xffffn << C3_IMP_P), NOW, DISP)).toBe(0n);
    expect(swapBumpAdj(IMPACT_Q, c3Of(NOW, 25n, 5n, 1000n, 0n, 1n), NOW, DISP)).toBe(433n); // pbps
  });
  test('impactBump mirrors _bump: arm on dAbs, coop pays none', () => {
    const c3 = c3Of(NOW, 25n, 5n, 1000n, 0n, 1n);
    const p = c3 >> C3_IMP_P;
    const b = bumpOf(MARK, 25n, DISP, 0n);
    expect(impactBump(7n, MARK, DISP, 999n, p, c3 & ~(0xffn << C3_IMP_AL), false, NOW)).toEqual({
      adj: 7n,
      al: 0n,
    });
    expect(impactBump(7n, MARK, DISP, 1000n, p, c3, false, NOW)).toEqual({ adj: 7n + b, al: 1n });
    expect(impactBump(7n, MARK, DISP, 0n, p, c3, true, NOW)).toEqual({ adj: 7n, al: 1n });
  });
});

test('edge out at the floored price (lift 1)', () => {
  expect(impactEdgeOut(2n * E18, MARK, true)).toBe(6000n * E18);
  expect(impactEdgeOut(6000n * E18, MARK, false)).toBe(2n * E18);
});

describe('ImpactFloorLib.ageFrom / MarkWordLib.staleThresholds (D-068 (4))', () => {
  test('free window: class default 3 s, flagged 10 s, codes, horizon, ttl/2 cap', () => {
    const { staleThresholds: th, floorAgeFrom } = SF;
    expect(th(345n, false, 0n, 0n, 0n)).toEqual({ grace: 3n, free: 3n });
    expect(th(345n, true, 0n, 0n, 0n)).toEqual({ grace: 3n, free: 10n });
    expect(th(4n, true, 0n, 0n, 0n)).toEqual({ grace: 2n, free: 2n });
    expect(th(345n, false, 5n | (12n << 8n), 0n, 0n)).toEqual({ grace: 5n, free: 5n });
    expect(th(345n, false, 0n, 2n | (8n << 10n), 60n)).toEqual({ grace: 1n, free: 1n });
    expect(th(345n, false, 0n, 0n, 60n)).toEqual({ grace: 3n, free: 60n });
    expect(th(345n, false, 0n, 0n, 250n)).toEqual({ grace: 3n, free: 172n });
    expect(floorAgeFrom(1000n, 345n, false, 0n, 0n, 0n)).toBe(1003n);
  });

  test('a mark inside the free window pays the base g10 (age 0)', () => {
    const c3 = (1000n | (40n << 16n) | (5n << 24n)) << C3_IMP_P;
    const now = 2000n;
    const at = (from: bigint) =>
      impactStep(
        10n ** 18n,
        10n ** 18n,
        10n ** 22n,
        ((10n ** 24n) << 128n) | (10n ** 24n),
        c3,
        from,
        0n,
        false,
        now,
      ).px;
    const inside = at(SF.floorAgeFrom(now - 3n, 345n, false, 0n, 0n, 0n));
    expect(inside).toBe(at(now));
    expect(at(SF.floorAgeFrom(now - 5n, 345n, false, 0n, 0n, 0n))).toBeGreaterThan(inside);
  });
});
