// Ports dex-evm test/v15/TollBumpM1Law.t.sol (feat/v15-rc) assertion for assertion.
import { describe, expect, test } from 'bun:test';
import { type BumpLeg, type BumpState, bumpToll, tollOf } from './tollBump.js';

const E18 = 10n ** 18n;
const G = E18;
/** packBump(bumpBps, decaySecs, kTrig). */
const pack = (b: bigint, d: bigint, k: bigint): bigint => b | (d << 12n) | (k << 20n);
/** A leg on `lane` with coverage-target code `cov` and book (r, l). */
const leg = (lane: number, cov: number, r = E18, l = E18, internal = false): BumpLeg => ({
  oracleBits: lane | (internal ? 64 : 0),
  covBits: cov << 6,
  reserves: r,
  liabilities: l,
});
const lanes = (moved: bigint, up: bigint): bigint => moved | (up << 64n);
const st = (o: Partial<BumpState>): BumpState => ({
  at: 1000n,
  lanes: lanes((1n << 3n) | (1n << 4n), 1n << 3n),
  entries: pack(100n, 30n, 20n),
  laneCls: 0n,
  ...o,
});
const t = (s: BumpState, i: BumpLeg, o: BumpLeg, now = 1000n): bigint =>
  bumpToll(s, G, G, i, o, now);

describe('TollBumpLib.bumpToll (TollBumpM1Law)', () => {
  test('direction gate and decay', () => {
    const s = st({});
    expect(t(s, leg(9, 0), leg(3, 0))).toBe(tollOf(G, 100n));
    expect(t(s, leg(3, 0), leg(9, 0))).toBe(0n);
    expect(t(s, leg(4, 0), leg(9, 0))).toBe(tollOf(G, 100n));
    expect(t(s, leg(9, 0), leg(4, 0))).toBe(0n);
    expect(t(s, leg(4, 0), leg(3, 0))).toBe(2n * tollOf(G, 100n));
    expect(t(s, leg(9, 0), leg(3, 0), 1015n)).toBe(tollOf(G, 50n));
    expect(t(s, leg(9, 0), leg(3, 0), 1030n)).toBe(0n);
  });

  test('healer exempt only to target', () => {
    const s = st({});
    const even = leg(9, 0);
    const over = (cov = 0) => leg(3, cov, 2n * E18, E18);
    const b = (gross: bigint, amountIn: bigint, i: BumpLeg, o: BumpLeg) =>
      bumpToll(s, gross, amountIn, i, o, 1000n);
    expect(b(E18 / 2n, G, even, over())).toBe(0n);
    expect(b(E18, G, even, over())).toBe(0n);
    expect(b((3n * E18) / 2n, G, even, over())).toBe(tollOf(E18 / 2n, 100n));
    const room = (2000n * 2n * E18 - 2010n * E18) / 2010n;
    expect(b(3n * E18, G, even, over(10))).toBe(tollOf(3n * E18 - room, 100n));
    expect(b(5n, G, even, leg(3, 0, 5n, 0n))).toBe(0n);
    expect(b(10n, G, even, leg(3, 0, 5n, 0n))).toBe(tollOf(5n, 100n));
    const under = leg(4, 0, E18 / 2n, E18);
    expect(b(G, E18 / 4n, under, leg(9, 0))).toBe(0n);
    expect(b(G, E18, under, leg(9, 0))).toBe(tollOf(G / 2n, 100n));
    expect(b(G, 0n, under, leg(9, 0))).toBe(tollOf(G, 100n));
    expect(b(G, G, leg(4, 0, 2n * E18, E18), leg(9, 0))).toBe(tollOf(G, 100n));
    expect(b(G, G, leg(9, 0), leg(3, 0, E18 / 2n, E18))).toBe(tollOf(G, 100n));
  });

  test('INTERNAL, class entry and unarmed', () => {
    const s = st({
      entries: pack(100n, 30n, 20n) | (pack(8n, 30n, 30n) << 64n),
      laneCls: 2n << 9n,
      lanes: lanes(1n << 3n, 1n << 3n),
    });
    const k0: BumpLeg = { oracleBits: 0, covBits: 0, reserves: E18, liabilities: E18 };
    expect(t(s, k0, leg(3, 0))).toBe(tollOf(G, 8n));
    expect(t(s, k0, leg(3, 0, E18, E18, true))).toBe(0n);
    expect(t({ ...s, lanes: 0n }, k0, leg(3, 0))).toBe(0n);
    expect(t({ ...s, at: 0n }, k0, leg(3, 0))).toBe(0n);
  });

  test('gen 0 lanes read the older stamp', () => {
    // gen 1 empty at 1_010, lane 3 up in gen 0 armed at 1_000: 15 s into a 30 s decay
    const s = st({ at: 1010n | (1000n << 40n), lanes: lanes(1n << 3n, 1n << 3n) << 128n });
    expect(t(s, leg(9, 0), leg(3, 0), 1015n)).toBe(tollOf(G, 50n));
  });
});
