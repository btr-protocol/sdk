import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as SF from './impactFloor.js';
import {
  C3_IMP_AL,
  C3_IMP_D,
  C3_IMP_P,
  C3_IMP_TD,
  decodeImpactOf,
  IMPACT_SUB,
  impactClsAge,
  impactArmAge,
  impactBump,
  impactDisp,
  impactEdgeOut,
  impactPaidArm,
  impactParams,
  impactParamsWord,
  impactStep,
  swapBumpAdj,
} from './impactFloor.js';

/** dex-evm `test/v15/ImpactFloorVectors.sol`, copied verbatim (generated there by
 *  `tools/impact-vectors.py` and asserted by `ImpactFloorLaw.test_vectors_exact`). Row: px, mark,
 *  vol, s0, c3, obs, s, selling, now, block, px', c3'. Refresh with
 *  `git -C <dex-evm> show <ref>:test/v15/ImpactFloorVectors.sol > test/fixtures/ImpactFloorVectors.sol`
 *  (then re-append `ImpactFloorTxVectors`). `ImpactFloorTxVectors`, appended, holds `stepTx` outputs
 *  with acc and ca printed by the contract (dex-evm c231145a). Row: px, mark, vol, s0, c3, obs, s,
 *  selling, now, block, acc, ca, px', c3', acc'. */
const FILE = readFileSync(
  new URL('../../test/fixtures/ImpactFloorVectors.sol', import.meta.url),
  'utf8',
);
const [SOL, SOL_TX] = FILE.split('library ImpactFloorTxVectors') as [string, string];
const rowsOf = (src: string) =>
  [...src.matchAll(/\/\/ (.+)\n\s*v\[\d+\] = \[uint256\(([^)]+)\), ([^\]]+)\];/g)].map((m) => ({
    name: m[1]!,
    v: [m[2]!, ...m[3]!.split(', ')].map((x) => BigInt(x)),
  }));
const nOf = (src: string) => Number(/uint256 internal constant N = (\d+);/.exec(src)![1]);
const ROWS = rowsOf(SOL);
const ROWS_TX = rowsOf(SOL_TX);

describe('ImpactFloorLib.stepTx vectors (dex-evm ImpactFloorVectors.sol, D-079 paid arm)', () => {
  test('fixture carries every contract row, follow-on toll rows among them', () => {
    expect(ROWS.length).toBe(nOf(SOL));
    expect(ROWS.length).toBe(48);
    expect(ROWS.some((r) => ((r.v[4]! >> (C3_IMP_P + 64n)) & 0xffn) !== 0n)).toBe(true);
  });
  for (const { name, v } of ROWS) {
    test(name, () => {
      const [px, mark, vol, s0, c3, obs, s, sel, now, bn, px1, c3n] = v as bigint[];
      const out = impactStep(px!, mark!, vol!, s0!, c3!, obs!, s!, sel === 1n, now!, bn!);
      expect(out.px).toBe(px1!);
      expect(out.c3).toBe(c3n!);
    });
  }
});

describe('ImpactFloorLib.stepTx vectors with acc and ca (ImpactFloorTxVectors, contract outputs)', () => {
  const C = ROWS_TX.map(({ v }) => v as bigint[]);
  test('fixture covers acc ≠ 0, u = 0, ca < 255, a charging sister arm and the DK edge', () => {
    expect(ROWS_TX.length).toBe(nOf(SOL_TX));
    expect(ROWS_TX.length).toBe(62);
    expect(C.filter((v) => v[10] !== 0n).length).toBeGreaterThanOrEqual(20);
    expect(C.some((v) => v[10] !== 0n && v[13] === v[4] && v[12] !== v[0])).toBe(true); // u 0 tolls
    expect(C.filter((v) => (v[11]! & 0xffn) < 255n).length).toBeGreaterThanOrEqual(20);
    // a sister arm younger than the leg's own, inside SW, moves px
    expect(
      C.some((v) => {
        const p = impactParamsWord(v[4]!);
        const { dt, sw } = impactArmAge(v[4]!, p, v[8]!, v[9]!);
        return (v[11]! & 0xffn) < dt && (v[11]! & 0xffn) < sw && v[12] !== v[0];
      }),
    ).toBe(true);
    const dk = ROWS_TX.filter((r) => r.name.startsWith('DK edge'));
    expect(dk.length).toBeGreaterThanOrEqual(4);
    // the edge pairs split on the arm: U·16 = |D'| stamps AL, one ppm short does not
    const al = (n: string) => (ROWS_TX.find((r) => r.name === n)!.v[13]! >> C3_IMP_AL) & 0xffn;
    expect(al('DK edge U 4000 x 64000 arms')).not.toBe(0n);
    expect(al('DK edge U 3999 x 63999 no arm')).toBe(0n);
    expect(al('DK edge acc U 4000 x 64000 arms')).not.toBe(0n);
    expect(al('DK edge acc U 3999 x 64000 no arm')).toBe(0n);
  });
  for (const { name, v } of ROWS_TX) {
    test(name, () => {
      const [px, mark, vol, s0, c3, obs, s, sel, now, bn, acc, ca, px1, c3n, acc1] = v as bigint[];
      const out = impactStep(
        px!,
        mark!,
        vol!,
        s0!,
        c3!,
        obs!,
        s!,
        sel === 1n,
        now!,
        bn!,
        false,
        acc!,
        ca!,
      );
      expect(out.px).toBe(px1!);
      expect(out.c3).toBe(c3n!);
      expect(out.acc).toBe(acc1!);
    });
  }
});

/** WETH seed (FOLLOWON.md sec 8): A 1000, LAM 40, CAP 5, H 2, DZ 20000, KB 60, SW 2, UA 1000, UD 25. */
const pack = (kb = 60n, sw = 2n, ua = 1000n, ud = 25n, a = 1000n, dz = 20_000n): bigint =>
  a |
  (40n << 16n) |
  (5n << 24n) |
  (2n << 32n) |
  (dz << 40n) |
  (kb << 64n) |
  (sw << 72n) |
  (ua << 80n) |
  (ud << 96n);
const c3Of = (p: bigint, td: bigint, d = 0n, al = 0n): bigint =>
  (p << C3_IMP_P) | (BigInt.asUintN(24, d) << C3_IMP_D) | (td << C3_IMP_TD) | (al << C3_IMP_AL);
const E18 = 10n ** 18n;
const MARK = 3000n * E18;
const BOOK = (1000n * E18) | ((1000n * E18) << 128n); // R = L = 1000: u ppm = vol / 1e15
const NOW = 1_765_000_000n;
const BN = 129_540_720n;
const ST = (BN % 255n) + 1n;
/** WETH at the owner cluster: σ 6912 pbps, vega 500 bps, minDisp 1 pbps → 346 pbps (3.46 bp). */
const S = impactDisp(6912n, 500n, 1n);
const ppm = (u: bigint): bigint => u * 10n ** 15n;
const alOf = (c3: bigint): bigint => (c3 >> C3_IMP_AL) & 0xffn;
/** One public fill at (NOW, bn); `acc` = the leg's size this block before it. */
const fill = (
  c3: bigint,
  u: bigint,
  selling: boolean,
  o: { bn?: bigint; acc?: bigint; coop?: boolean } = {},
) => {
  const r = impactStep(
    MARK,
    MARK,
    ppm(u),
    BOOK,
    c3,
    NOW,
    S,
    selling,
    NOW,
    o.bn ?? BN,
    o.coop ?? false,
    o.acc ?? 0n,
  );
  return { paid: selling ? MARK - r.px : r.px - MARK, c3: r.c3, acc: r.acc };
};
/** ⌈mark·KB·s·w·amp⌉ with w = (SW − dt)/(SW − 1) (dt 0 → 1), amp = (UDk + min(m, 3 UDk)) / UDk. */
const toll = (kb: bigint, sw: bigint, dt: bigint, m = 0n, ud = 25n): bigint => {
  const udk = ud * 1000n;
  const num =
    MARK * kb * S * (dt === 0n ? sw - 1n : sw - dt) * (udk + (m < 3n * udk ? m : 3n * udk));
  const den = (sw - 1n) * 20_000_000n * udk;
  return (num + den - 1n) / den;
};

describe('D-079: the arm is paid for (20·U ≥ KB·UA·amp(|D′|))', () => {
  test('from rest: 2000 ppm inside the DZ does not arm, 5000 does; dust never arms', () => {
    expect(alOf(fill(c3Of(pack(), NOW - 30n), 2000n, false).c3)).toBe(0n);
    const armed = fill(c3Of(pack(), NOW - 30n), 5000n, false);
    expect([armed.paid, alOf(armed.c3)]).toEqual([0n, ST]); // an arm never pays for itself
    expect(alOf(fill(c3Of(pack(), NOW - 30n), 999n, false).c3)).toBe(0n);
  });
  test('split clip: sub-paid slices in one block add up (U), the paying slice arms', () => {
    // three 2000 ppm buys in one block: U 2000, 4000, 6000; arms once U pays the cover
    let c3 = c3Of(pack(), NOW - 30n);
    let acc = 0n;
    const al: bigint[] = [];
    for (let i = 0; i < 3; i++) {
      const r = fill(c3, 2000n, false, { acc });
      c3 = r.c3;
      acc = r.acc;
      al.push(alOf(c3));
    }
    expect(acc).toBe(6000n << IMPACT_SUB);
    expect(al[2]).toBe(ST);
    expect(al[0]).toBe(0n);
    // the same slices each with acc 0 arm on the carried one-sided |D'| (A-2202: U·DK ≥ |D'|)
    let c = c3Of(pack(), NOW - 30n);
    const fresh: bigint[] = [];
    for (let i = 0; i < 2; i++) {
      c = fill(c, 2000n, false).c3;
      fresh.push(alOf(c));
    }
    expect(fresh).toEqual([0n, ST]);
  });
  test('impactPaidArm: UA gate, KB·UA cover, amp on |D′|', () => {
    const p = pack();
    expect(impactPaidArm(999n, 0n, p, 1n, false)).toBe(false);
    // UD 25 000 ppm: at |D′| 0 the cover is KB·UA/20 = 3000; at |D′| 75 000 (cap) 4×
    expect(impactPaidArm(2999n, 0n, p, 1n, false)).toBe(false);
    expect(impactPaidArm(3000n, 0n, p, 1n, false)).toBe(true);
    expect(impactPaidArm(11_999n, 75_000n, p, 1n, false)).toBe(false);
    expect(impactPaidArm(12_000n, 900_000n, p, 1n, false)).toBe(true);
    expect(impactPaidArm(3000n, 0n, pack(60n, 2n, 1000n, 0n), 1n, false)).toBe(true); // UD 0: amp 1
  });
});

describe('follow-on toll: block window, amp, coop', () => {
  test('same block and next block pay in full, SW 2 expires at dt 2', () => {
    const at = (bn: bigint) => fill(c3Of(pack(), NOW, 0n, ST), 500n, false, { bn });
    expect(at(BN).paid).toBe(toll(60n, 2n, 0n));
    expect(at(BN + 1n).paid).toBe(toll(60n, 2n, 1n));
    const gone = at(BN + 2n);
    expect([gone.paid, alOf(gone.c3)]).toEqual([0n, 0n]);
  });
  test('SW 7 tail is linear; a stale stamp (tD > 15 s) reads as no arm', () => {
    expect(fill(c3Of(pack(60n, 7n), NOW, 0n, ST), 500n, false, { bn: BN + 3n }).paid).toBe(
      toll(60n, 7n, 3n),
    );
    expect(fill(c3Of(pack(), NOW - 16n, 0n, ST), 500n, false).paid).toBe(0n);
  });
  test('amp rides the decayed |D| before the swap (3× at 2 UD, 4× capped)', () => {
    // a restoring sell inside |D| pays no floor: the toll alone
    expect(fill(c3Of(pack(), NOW, 50_000n, ST), 500n, true).paid).toBe(toll(60n, 2n, 0n, 50_000n));
    expect(fill(c3Of(pack(), NOW, 50_000n, ST), 500n, true).paid).toBe(3n * toll(60n, 2n, 0n));
    expect(fill(c3Of(pack(), NOW, 300_000n, ST), 500n, true).paid).toBe(4n * toll(60n, 2n, 0n));
  });
  test('a coop fill pays none, carries the arm and arms when paid', () => {
    const c = fill(c3Of(pack(), NOW, 0n, ST), 500n, true, { coop: true });
    expect([c.paid, alOf(c.c3)]).toEqual([0n, ST]);
    const arm = fill(c3Of(pack(), NOW - 30n), 5000n, false, { coop: true });
    expect(alOf(arm.c3)).toBe(ST);
    expect(fill(arm.c3, 500n, false).paid).toBe(toll(60n, 2n, 0n, 5000n)); // m = the arm's D
  });
  test('armAge wraps across block % 255', () => {
    const p = pack(60n, 7n);
    expect(impactArmAge(c3Of(p, NOW, 0n, 254n), p, NOW, 255n * 10n ** 6n + 3n)).toEqual({
      dt: 5n,
      sw: 7n,
    });
    expect(impactArmAge(c3Of(p, NOW, 0n, 0n), p, NOW, BN)).toEqual({ dt: 7n, sw: 7n });
  });
  test('swapBumpAdj is the size-free toll of the next public fill; 0 disarmed', () => {
    const c3 = c3Of(pack(), NOW, 0n, ST);
    expect(swapBumpAdj(MARK, c3, NOW, BN, S)).toBe(toll(60n, 2n, 0n));
    expect(swapBumpAdj(MARK, c3, NOW, BN + 2n, S)).toBe(0n);
    expect(swapBumpAdj(MARK, c3 & ~(0xffffn << C3_IMP_P), NOW, BN, S)).toBe(0n);
  });
  test('impactBump: KB 0 clears AL; coop pays none', () => {
    const c3 = c3Of(pack(), NOW, 0n, ST);
    const p = impactParamsWord(c3);
    expect(
      impactBump(
        7n,
        MARK,
        S,
        0n,
        true,
        impactParamsWord(c3Of(pack(0n, 0n), NOW)),
        c3,
        false,
        NOW,
        BN,
      ),
    ).toEqual({ adj: 7n, al: 0n });
    expect(impactBump(7n, MARK, S, 0n, false, p, c3, true, NOW, BN)).toEqual({ adj: 7n, al: ST });
  });
  test('vol 0 neither pays nor arms nor counts', () => {
    const c3 = c3Of(pack(), NOW, 0n, ST);
    expect(impactStep(MARK, MARK, 0n, BOOK, c3, NOW, S, false, NOW, BN, false, 9n)).toEqual({
      px: MARK,
      c3,
      acc: 9n,
    });
  });
});

/** dex-evm 43c0e3eb ImpactFloorLaw.test_sub_ppm_slices_sum (A-2513). */
describe('A-2513: sub-ppm slices toll and sum', () => {
  const dust = ppm(3n) / 4n; // 0.75 ppm
  test('u = 0 dust on a live arm pays the toll, leaves C3, U += 768', () => {
    const live = c3Of(pack(), NOW, 0n, ST);
    const r = impactStep(MARK, MARK, dust, BOOK, live, NOW, S, false, NOW, BN + 1n);
    expect(r.px - MARK).toBe(toll(60n, 2n, 1n));
    expect(r.c3).toBe(live);
    expect(r.acc).toBe(768n);
    const sold = impactStep(MARK, MARK, dust, BOOK, live, NOW, S, true, NOW, BN + 1n);
    expect(MARK - sold.px).toBe(toll(60n, 2n, 1n));
  });
  test('5120 slices of 0.75 ppm == one 3840 ppm fill (D, tD, AL, U)', () => {
    let c3 = c3Of(pack(), NOW - 30n);
    let acc = 0n;
    for (let j = 0n; j < 5120n; j++) {
      const r = impactStep(MARK, MARK, dust, BOOK, c3, NOW, S, false, NOW, BN, false, acc);
      c3 = r.c3;
      acc = r.acc;
      if (j < 8n)
        expect(BigInt.asIntN(24, (c3 >> C3_IMP_D) & 0xffffffn)).toBe(((j + 1n) * 3n) / 4n);
    }
    const merged = fill(c3Of(pack(), NOW - 30n), 3840n, false);
    expect(c3).toBe(merged.c3);
    expect(alOf(c3)).toBe(ST);
    expect(acc >> IMPACT_SUB).toBe(3840n);
    expect(acc).toBe(merged.acc);
  });
  test('sister class arm (ca) charges as the leg own at max(m, CM·500)', () => {
    const c3 = c3Of(pack(), NOW - 30n);
    expect(swapBumpAdj(MARK, c3, NOW, BN, S)).toBe(0n);
    expect(swapBumpAdj(MARK, c3, NOW, BN, S, impactClsAge(2n, 100n))).toBe(
      toll(60n, 2n, 1n, 50_000n),
    );
    expect(impactClsAge(0n, 7n)).toBe(255n);
    expect(impactClsAge(2n, 7n, 300n)).toBe(255n);
  });
});

describe('params and impactOf', () => {
  test('u104 params decode, UD at 96', () => {
    expect(impactParams(c3Of(pack(), 0n))).toEqual({
      a: 1000,
      lam: 40,
      cap: 5,
      h: 2,
      dz: 20_000,
      kb: 60,
      sw: 2,
      ua: 1000,
      ud: 25,
    });
  });
  test('decodeImpactOf: AL at 160, U u32 at 168, CA u8 at 200, CM u11 at 208', () => {
    const c3 = c3Of(pack(), NOW, -1234n, ST);
    const w = (c3 >> C3_IMP_D) | (0xfedcba98n << 168n) | (3n << 200n) | (0x7ffn << 208n);
    expect((w >> 160n) & 0xffn).toBe(ST);
    expect(decodeImpactOf(w)).toEqual({ c3, armSum: 0xfedcba98n, ca: 3n, cm: 0x7ffn });
    expect(impactClsAge(3n, 0x7ffn, 1n)).toBe(3n | ((500n * 0x7ffn) << 8n));
  });
});

describe('disp_live', () => {
  test('minDisp + σ·vega / 1e4, floored, capped at MAXD', () => {
    expect(S).toBe(346n);
    expect(impactDisp(0n, 500n, 2172n)).toBe(2172n);
    expect(impactDisp(10n ** 9n, 10_000n, 0n)).toBe(900_000n);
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
        0n,
      ).px;
    const inside = at(SF.floorAgeFrom(now - 3n, 345n, false, 0n, 0n, 0n));
    expect(inside).toBe(at(now));
    expect(at(SF.floorAgeFrom(now - 5n, 345n, false, 0n, 0n, 0n))).toBeGreaterThan(inside);
  });
});
