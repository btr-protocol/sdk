import { describe, expect, test } from 'bun:test';
import vectors from '../../test/fixtures/impact-vectors-v15.json';
import {
  C3_IMP_AL,
  C3_IMP_P,
  C3_IMP_TD,
  impactBump,
  impactEdgeOut,
  impactParams,
  impactStep,
  swapBumpAdj,
} from './impactFloor.js';

const big = (s: string): bigint => BigInt(s);

type Row = (typeof vectors.rows)[number];
type BumpRow = (typeof vectors.bump)[number];

const run = (r: Row | BumpRow, coop = false) =>
  impactStep(
    big(r.px),
    big(r.mark),
    big(r.vol),
    big(r.s0),
    big(r.c3),
    big(r.obs),
    r.selling === '1' || r.selling === true,
    big(r.now),
    coop,
  );

describe('ImpactFloorLib.step vectors (dex-evm test/v15/ImpactFloorVectors.sol)', () => {
  test('fixture carries all 38 contract rows', () => {
    expect(vectors.rows.length).toBe(38);
  });
  for (const r of vectors.rows) {
    test(r.name, () => {
      const out = run(r);
      expect(out.px).toBe(big(r.px1));
      expect(out.c3).toBe(big(r.c3n));
    });
  }
});

describe('swap-armed bump vectors (ImpactFloorLib.step under forge, coop flag)', () => {
  test('fixture carries the 33 generated rows', () => {
    expect(vectors.bump.length).toBe(33);
  });
  for (const r of vectors.bump) {
    test(r.name, () => {
      const out = run(r, r.coop);
      expect(out.px).toBe(big(r.px1));
      expect(out.c3).toBe(big(r.c3n));
    });
  }
  const row = (name: string): BumpRow => {
    const r = vectors.bump.find((x) => x.name === name);
    if (!r) throw new Error(`missing row ${name}`);
    return r;
  };
  const al = (c3: string): bigint => (big(c3) >> C3_IMP_AL) & 0xffn;
  const paid = (r: BumpRow): bigint =>
    r.selling ? big(r.px) - big(r.px1) : big(r.px1) - big(r.px);
  // SB 10 bps over SW 5 s on mark 3000e18: ⌈mark·10·(5 − dt) / 5e4⌉
  const b10 = (dt: bigint): bigint => (3000n * 10n ** 18n * 10n * (5n - dt) + 49_999n) / 50_000n;
  test('arming: own arm free, u ≥ UA stamps AL 1, u < UA does not', () => {
    for (const n of [
      'arm: u 2000 >= UA buys at rest, own arm free, AL 1',
      'arm: u = UA exactly arms',
    ]) {
      expect(paid(row(n))).toBe(0n);
      expect(al(row(n).c3n)).toBe(1n);
    }
    const below = row('below UA at rest: no pay, no arm');
    expect(paid(below)).toBe(0n);
    expect(al(below.c3n)).toBe(0n);
  });
  test('decay: B·(1 − dt/W) on each later swap, either side, arm carried then dropped', () => {
    for (let dt = 0n; dt < 7n; dt++) {
      const r = row(`decay chain: sub-UA swap at dt ${dt}`);
      expect(paid(r)).toBe(dt < 5n ? b10(dt) : 0n);
      expect(al(r.c3n)).toBe(dt < 5n ? dt + 1n : 0n);
    }
  });
  test('same tx: a second swap in the arm second pays B in full', () => {
    expect(paid(row('same tx: second swap pays full B (sell)'))).toBe(b10(0n));
    const rearm = row('same tx: second arming swap pays full B, AL 1');
    expect(paid(rearm)).toBe(b10(0n));
    expect(al(rearm.c3n)).toBe(1n);
  });
  test('coop: no swap bump, still arms and carries; the floor still applies', () => {
    const c = row('coop: sub-UA fill on an armed leg pays none, carries AL 2');
    expect(paid(c)).toBe(0n);
    expect(al(c.c3n)).toBe(2n);
    expect(paid(row('coop: u >= UA arms without paying'))).toBe(0n);
    expect(al(row('coop: u >= UA arms without paying').c3n)).toBe(1n);
    const floorOnly = paid(row('coop: floor still charged, bump exempt (buy u 30%)'));
    expect(floorOnly > 0n).toBe(true);
    expect(paid(row('public twin of the coop floor row pays floor + bump')) - floorOnly).toBe(
      b10(1n),
    );
  });
  test('the bump never moves the C3 params or the low bits', () => {
    const keep = ~((0xffffffn << 88n) | (0xffffffffn << 112n) | (0xffn << C3_IMP_AL));
    for (const r of vectors.bump) expect(big(r.c3n) & keep).toBe(big(r.c3) & keep);
  });
});

/** The replay seed (A 1000, LAM 40, CAP 5, H 2, DZ 20000) plus swap bump SB/SW/UA, D 0, tD `td`. */
const c3Of = (td: bigint, sb = 0n, sw = 0n, ua = 0n): bigint =>
  ((1000n |
    (40n << 16n) |
    (5n << 24n) |
    (2n << 32n) |
    (20_000n << 40n) |
    (sb << 64n) |
    (sw << 72n) |
    (ua << 80n)) <<
    C3_IMP_P) |
  (td << C3_IMP_TD);
const MARK = 3000n * 10n ** 18n;
const BOOK = (1000n * 10n ** 18n) | ((1000n * 10n ** 18n) << 128n); // R = L = 1000
const NOW = 1_765_000_000n;

describe('params decode', () => {
  test('replay seed', () => {
    expect(impactParams(c3Of(0n, 10n, 5n, 1000n))).toEqual({
      a: 1000,
      lam: 40,
      cap: 5,
      h: 2,
      dz: 20_000,
      sb: 10,
      sw: 5,
      ua: 1000,
    });
  });
});

describe('swap-armed bump helpers', () => {
  const vol = 10n * 10n ** 18n; // u 1% of L: inside DZ, so any move is the bump
  test('swapBumpAdj reads the arm (AL), not tD, and is 0 on a disarmed leg', () => {
    const p = c3Of(NOW - 2n, 10n, 5n, 1000n);
    expect(swapBumpAdj(MARK, p, NOW)).toBe(0n); // AL 0: never armed
    const armed = p | (3n << C3_IMP_AL); // tA = tD − 2 = NOW − 4
    expect(swapBumpAdj(MARK, armed, NOW)).toBe((MARK * 10n * 1n + 49_999n) / 50_000n);
    expect(swapBumpAdj(MARK, armed & ~(0xffffn << C3_IMP_P), NOW)).toBe(0n);
    expect(impactStep(MARK, MARK, vol, BOOK, armed, NOW, true, NOW).px).toBe(
      MARK - swapBumpAdj(MARK, armed, NOW),
    );
  });
  test('impactBump mirrors _bump: SB 0 clears AL; coop pays none', () => {
    const p = c3Of(NOW, 10n, 5n, 1000n) >> C3_IMP_P;
    const c3 = c3Of(NOW, 10n, 5n, 1000n) | (1n << C3_IMP_AL);
    expect(impactBump(7n, MARK, 1n, p, c3, false, NOW)).toEqual({ adj: 7n + MARK / 1000n, al: 1n });
    expect(impactBump(7n, MARK, 1n, p, c3, true, NOW)).toEqual({ adj: 7n, al: 1n });
    expect(impactBump(7n, MARK, 1000n, p & ~(0xffn << 64n), c3, false, NOW)).toEqual({
      adj: 7n,
      al: 0n,
    });
  });
});

test('edge out at the floored price (lift 1)', () => {
  expect(impactEdgeOut(2n * 10n ** 18n, MARK, true)).toBe(6000n * 10n ** 18n);
  expect(impactEdgeOut(6000n * 10n ** 18n, MARK, false)).toBe(2n * 10n ** 18n);
});
