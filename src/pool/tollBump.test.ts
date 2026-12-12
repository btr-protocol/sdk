// Ports dex-evm test/v15/TollBumpM1Law.t.sol + test/unit/TollBumpLaw.t.sol (feat/v15-toll-respec,
// D-066 + D-068) assertion for assertion.
import { describe, expect, test } from 'bun:test';
import {
  type BumpLeg,
  type BumpState,
  MAX_RATE,
  bumpToll,
  packBump as pack,
  rateAt,
  tollOf,
  trips,
} from './tollBump.js';

const G = 10n ** 18n;
/** σ code 0x70 = 8192 pbps on every lane (no class floor), so kBp N charges N·SIG / 1e7 of gross. */
const SIG = 8192n;
const leg = (lane: number, internal = false, sigmaPbps = SIG): BumpLeg => ({
  oracleBits: lane | (internal ? 64 : 0),
  sigmaPbps,
});
const lanes = (moved: bigint, up: bigint): bigint => moved | (up << 64n);
const st = (o: Partial<BumpState>): BumpState => ({
  at: 1000n,
  lanes: lanes((1n << 3n) | (1n << 4n), 1n << 3n),
  entries: pack(100n, 30n, 20n),
  laneCls: 0n,
  ...o,
});
const t = (s: BumpState, i: BumpLeg, o: BumpLeg, now = 1000n, gross = G): bigint =>
  bumpToll(s, gross, i, o, now);

describe('TollBumpLib.bumpToll (TollBumpM1Law)', () => {
  test('direction gate and decay', () => {
    const s = st({});
    expect(t(s, leg(9), leg(3))).toBe(tollOf(G, 100n * SIG));
    expect(t(s, leg(3), leg(9))).toBe(0n);
    expect(t(s, leg(4), leg(9))).toBe(tollOf(G, 100n * SIG));
    expect(t(s, leg(9), leg(4))).toBe(0n);
    expect(t(s, leg(4), leg(3))).toBe(2n * tollOf(G, 100n * SIG));
    expect(t(s, leg(9), leg(3), 1015n)).toBe(tollOf(G, 50n * SIG));
    expect(t(s, leg(9), leg(3), 1030n)).toBe(0n);
  });

  test('D-066: healers pay the whole bump (no room)', () => {
    const s = st({});
    expect(t(s, leg(9), leg(3), 1000n, G / 2n)).toBe(tollOf(G / 2n, 100n * SIG));
    expect(t(s, leg(9), leg(3), 1000n, 5n)).toBe(tollOf(5n, 100n * SIG));
    expect(t(s, leg(4), leg(3))).toBe(2n * tollOf(G, 100n * SIG));
    expect(t(s, leg(9), leg(3), 1015n)).toBe(tollOf(G, 50n * SIG));
    expect(t({ ...s, lanes: 0n }, leg(4), leg(3))).toBe(0n);
  });

  test('INTERNAL, class entry and unarmed', () => {
    const s = st({
      entries: pack(100n, 30n, 20n) | (pack(8n, 30n, 30n) << 64n),
      laneCls: 2n << 9n,
      lanes: lanes(1n << 3n, 1n << 3n),
    });
    const k0 = leg(0);
    expect(t(s, k0, leg(3))).toBe(tollOf(G, 8n * SIG));
    expect(t(s, k0, leg(3, true))).toBe(0n);
    expect(t({ ...s, lanes: 0n }, k0, leg(3))).toBe(0n);
    expect(t({ ...s, at: 0n }, k0, leg(3))).toBe(0n);
  });

  test('shipped seed: entry 6 alone charges a class-6 lane, others read the off default', () => {
    const e = pack(2n, 4n, 60n) << (32n * 6n);
    const s = st({
      entries: e,
      laneCls: 6n << 12n,
      lanes: lanes((1n << 4n) | (1n << 3n), (1n << 4n) | (1n << 3n)),
    });
    expect(t(s, leg(9), leg(4, false, 4864n))).toBe(tollOf(G, 2n * 4864n));
    expect(t(s, leg(9), leg(4, false, 4864n), 1001n)).toBe(tollOf(G, (2n * 4864n * 3n) / 4n));
    expect(t(s, leg(9), leg(4, false, 4864n), 1004n)).toBe(0n);
    expect(t(s, leg(9), leg(3))).toBe(0n);
  });

  test('gen 0 lanes read the older stamp', () => {
    const s = st({ at: 1010n | (1000n << 40n), lanes: lanes(1n << 3n, 1n << 3n) << 128n });
    expect(t(s, leg(9), leg(3), 1015n)).toBe(tollOf(G, 50n * SIG));
  });

  test('an endpoint caps at MAX_RATE (4095 bps)', () => {
    const s = st({ entries: pack(4095n, 30n, 20n) });
    expect(t(s, leg(9), leg(3, false, 1n << 26n))).toBe(tollOf(G, MAX_RATE));
    expect(tollOf(G, MAX_RATE)).toBe((G * 4095n) / 10_000n);
  });
});

describe('TollBumpLib.trips / rateAt (TollBumpLaw)', () => {
  test('D-068 sqrt-dt trigger', () => {
    expect(trips(800n, 4864n, 4n, 60n)).toBe(true);
    expect(trips(800n, 4864n, 348n, 60n)).toBe(false);
    expect(trips(0n, 4864n, 4n, 0n)).toBe(false);
    expect(trips(1n, 4864n, 4n, 0n)).toBe(true);
    // exact boundary: mv² · 720000 = kTrig² · σ² · dt
    expect(trips(600n, 1000n, 72n, 60n)).toBe(true);
    expect(trips(599n, 1000n, 72n, 60n)).toBe(false);
  });

  test('rateAt: linear, future stamp full, zeros read 0', () => {
    expect(rateAt(100n, 4n, 9728n, 101n)).toBe(7296n);
    expect(rateAt(100n, 4n, 9728n, 99n)).toBe(9728n);
    expect(rateAt(0n, 4n, 9728n, 101n)).toBe(0n);
    expect(rateAt(100n, 0n, 9728n, 101n)).toBe(0n);
    expect(rateAt(100n, 4n, 9728n, 104n)).toBe(0n);
  });
});

describe('v15 lanes 64..127 (S_BUMP_LANES_HI / LANE_CLS_HI)', () => {
  test('a lane past 64 reads the hi words at lane − 64, same stamps', () => {
    const lo = lanes(1n << 3n, 1n << 3n);
    const s = st({ lanes: 0n, lanesHi: lo });
    const hi = { ...leg(3), lane: 67 };
    expect(t(s, leg(9), hi)).toBe(tollOf(G, 100n * SIG));
    // lane 3 itself is not armed here: the hi word never leaks into the low lanes
    expect(t(s, leg(9), leg(3))).toBe(0n);
    // its class comes from LANE_CLS_HI: class 2's entry (kBp 50) wins over the default
    const e = pack(100n, 30n, 20n) | (pack(50n, 30n, 20n) << 64n);
    const c = st({ lanes: 0n, lanesHi: lo, entries: e, laneClsHi: 2n << 9n });
    expect(t(c, leg(9), hi)).toBe(tollOf(G, 50n * SIG));
    expect(t(st({ lanes: 0n }), leg(9), hi)).toBe(0n); // no hi word: unarmed
  });
});
