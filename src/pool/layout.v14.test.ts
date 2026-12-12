/**
 * v14 (`storageVersion() == 14`, dex-evm e3472d0f `LayoutV14Lib`) detection, leg decode and
 * fail-closed behaviour. No RPC: a mock answers `storageVersion()` (eth_call) and reads by slot.
 *
 * The leg table and flags are the post-flip fork values: new id ← old index ← token and the v13
 * numbering's per-leg word. Tokens are concrete addresses (index probe = uint160 & 127).
 */
import { describe, expect, test } from 'bun:test';
import { keccak256 } from '../eth/index';
import type { Eip1193Provider } from '../eth/types';
import { decodeCovBits, decodeKneeBits } from './cov';
import { canonicalFlags } from './flags';
import {
  LAYOUT_TAG_V14,
  POOL_VERSION_V14,
  V14_COLD,
  V14_KEY_ROOT_TEXT,
  V14_POOL,
  V14_SLOTS,
  v14ColdRec,
  v14LegBase,
} from './layout.v14.generated';
import {
  V15_COLD_HI_TEXT,
  V15_HI_TEXT,
  V15_SLOTS,
  v15HiColdRec,
  v15HiLegBase,
} from './layout.v15.generated';
import {
  LAYOUT_TAG_V15,
  UnsupportedPoolLayout,
  idxOfRho,
  isV15Layout,
  mappingBase,
  readBumpState,
  readClassHead,
  readCurve,
  readCustody,
  readLegCov,
  readLegV14,
  readMarks,
  readOracleConfig,
  readPoolGates,
  readPoolLayout,
  readSolvencyState,
} from './storage';

const word = (v: bigint | number | string) =>
  `0x${BigInt(v).toString(16).padStart(64, '0')}` as const;
const put = (w: bigint, off: number, width: number, v: bigint | number) =>
  w | (BigInt(v) << BigInt(off));

const POOL = `0x${'aa'.repeat(20)}` as const;

/** New id ← token. The symbols are the post-flip order. */
const SYMBOLS = [
  'USDC',
  'WETH',
  'WMON',
  'USDT0',
  'AUSD',
  'WBTC',
  'CBBTC',
  'MUSD',
  'GHO',
  'USDE',
  'SYRUPUSDC',
  'USDAT',
  'XAUT0',
] as const;
/** v13-numbered `Asset.flags`, read off the fork after the flip. */
const FLAGS: Record<(typeof SYMBOLS)[number], number> = {
  USDC: 0x03ae,
  WETH: 0x008e,
  WMON: 0x008f,
  WBTC: 0x008f,
  CBBTC: 0x008f,
  XAUT0: 0x000f,
  USDT0: 0x02ae,
  AUSD: 0x02ae,
  MUSD: 0x02ae,
  GHO: 0x02ae,
  USDE: 0x02ae,
  USDAT: 0x02ae,
  SYRUPUSDC: 0x002e,
};
const tok = (i: number) => `0x${(i + 1).toString(16).padStart(40, '0')}` as const;
const idxOf = (symbol: (typeof SYMBOLS)[number]) => SYMBOLS.indexOf(symbol);

/** A P8 wire-3 lane-7 word + its class table, from storage.test.ts's fixtures. */
const LANE7 = '0xaaea26c01c002823bc223484000023bc2d931c002823bc22340c03ffe3bc16d6' as const;
const CLS = [
  '000000000000000000000000000000000000000000000000000000000a692249',
  '000000000500323fc0000a00647f80002581909600007d03212c0000500323fc',
  '00000000000000000000000000000000000000000000280191fe0000500323fc',
] as const;

/** The post-flip v14 storage for the 13-leg core pool. */
function v14Slots(): Map<bigint, string> {
  const s = new Map<bigint, string>();
  // POOL word: tag 14 | legCount 13 | curveCount 13 | deposit gate closed | lastGoodC.
  let pool = 0n;
  pool = put(pool, ...V14_POOL.LAYOUT_TAG, POOL_VERSION_V14);
  pool = put(pool, 24, 8, SYMBOLS.length);
  pool = put(pool, 32, 8, SYMBOLS.length);
  pool = put(pool, 0, 8, 2); // bit 1 = deposits closed
  pool = put(pool, 168, 40, 970_000_000n);
  s.set(V14_SLOTS.POOL_HOT, word(pool));
  // A v14 pool is a PoolProxy: the slot-127 impl copy must exist (detection requires it).
  s.set(V14_SLOTS.IMPL_COPY, word(`0x${'11'.repeat(20)}`));

  // TOKEN_INDEX: 128 u8 lanes, entry id + 1 at lane uint160(token) & 127.
  const ix = [0n, 0n, 0n, 0n];
  for (let i = 0; i < SYMBOLS.length; i++) {
    const lane = Number(BigInt(tok(i)) & 127n);
    ix[lane >> 5] = put(ix[lane >> 5]!, 8 * (lane & 31), 8, i + 1);
  }
  for (let k = 0; k < 4; k++) s.set(V14_SLOTS.TOKEN_INDEX + BigInt(k), word(ix[k]!));

  // One leg per id: BOOK, DYN, KEY, TOKEN, cold C0/C1/C3.
  for (let i = 0; i < SYMBOLS.length; i++) {
    const base = v14LegBase(i)!;
    const cold = v14ColdRec(i)!;
    const book = BigInt(1000 + i) | (BigInt(2000 + i) << 128n);
    let dyn = 10n ** 18n; // liquidityIndexWad
    dyn = put(dyn, 72, 32, 1_800_000_000); // expAt
    dyn = put(dyn, 104, 24, 17n << 7n); // expHwCode: 17 << 0
    dyn = put(dyn, 128, 24, (10n << 5n) | 3n); // minLiqCode: 10 * 10^3
    dyn = put(dyn, 152, 104, 7); // invested
    let key = BigInt(FLAGS[SYMBOLS[i]!]);
    key = put(key, 16, 5, 6); // decimals
    key = put(key, 21, 6, i); // leg id (internal)
    key = put(key, 27, 8, 7 | 128); // lane 7 | UOA
    key = put(key, 35, 16, 5); // minFee
    key = put(key, 51, 16, 700); // vega
    key = put(key, 67, 20, 1000); // minDispersion
    key = put(key, 87, 32, 0xdead); // covBits
    key = put(key, 119, 16, 0x123); // kneeBits
    key = put(key, 135, 7, i); // curveRef (cold lane i)
    key = put(key, 142, 7, 0x7f); // anchorLeg ROOT
    let tokWord = BigInt(tok(i));
    tokWord = put(tokWord, 160, 8, i % 3); // family
    tokWord = put(tokWord, 168, 32, i); // defaultRow
    tokWord = put(tokWord, 232, 16, 0xffff); // depositCap
    tokWord = put(tokWord, 248, 8, 3); // deadSeedPow10
    s.set(base, word(book));
    s.set(base + 1n, word(dyn));
    s.set(base + 2n, word(key));
    s.set(base + 3n, word(tokWord));
    // C0 anchor (0 for base) | curveId (i + 1); C1 treasury 5; C3 maxLiabWeight 100.
    s.set(cold, word((i === 0 ? 0n : BigInt(tok(0))) | (BigInt(i + 1) << 160n)));
    s.set(cold + 1n, word(5));
    s.set(cold + 3n, word(100));
  }

  // Curve index lane i: curveId i + 1 | slot (900 + i) << 16; blob m=1, dispRef 500.
  const ci = [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n];
  for (let i = 0; i < SYMBOLS.length; i++) {
    const entry = BigInt(i + 1) | (BigInt(900 + i) << 16n);
    ci[i >> 3] = put(ci[i >> 3]!, 32 * (i & 7), 32, entry);
    const blob = 1n | (500n << 232n);
    s.set(900n + BigInt(i), word(blob));
    s.set(901n + BigInt(i), word(0));
    s.set(902n + BigInt(i), word(0));
  }
  for (let k = 0; k < 8; k++) s.set(V14_SLOTS.CURVE_INDEX + BigInt(k), word(ci[k]!));

  // Mark store: lane 7 in word 1 (slot 23), classes in the pool's own page.
  s.set(V14_SLOTS.MARKS + 1n, LANE7);
  s.set(V14_SLOTS.LANE_CLS, `0x${CLS[0]}`);
  s.set(V14_SLOTS.CLS_A, `0x${CLS[1]}`);
  s.set(V14_SLOTS.CLS_B, `0x${CLS[2]}`);
  return s;
}

const providerWith = (storageVersion: number, slots: Map<bigint, string>): Eip1193Provider =>
  ({
    request: async ({ method, params }: { method: string; params: unknown[] }) => {
      if (method === 'eth_call') return word(storageVersion);
      if (method === 'eth_getCode') return '0x';
      return slots.get(BigInt(params[1] as string)) ?? word(0);
    },
  }) as unknown as Eip1193Provider;

describe('v14 layout detection', () => {
  test('version alone resolves only the retired layouts; 14 needs the slot-5 tag', async () => {
    expect((await readPoolLayout(providerWith(5, new Map()), POOL)).layout).toBe(5);
    expect((await readPoolLayout(providerWith(9, new Map()), POOL)).layout).toBe(5);
    expect((await readPoolLayout(providerWith(12, new Map()), POOL)).layout).toBe(10);
    const v14 = await readPoolLayout(providerWith(14, v14Slots()), POOL);
    expect(v14).toMatchObject({
      storageVersion: 14,
      layoutTag: LAYOUT_TAG_V14,
      layout: 14,
      closedGates: 2,
      profile: 0,
    });
    // gates: the closed bit is the v12 per-leg gate's new pool-wide home
    expect(await readPoolGates(providerWith(14, v14Slots()), POOL)).toEqual({
      swapGated: false,
      depositGated: true,
    });
  });

  test('unknown version / tag / profile / impl fails closed with UnsupportedPoolLayout', async () => {
    for (const v of [0, 13, 15, 255]) {
      await expect(readPoolLayout(providerWith(v, new Map()), POOL)).rejects.toBeInstanceOf(
        UnsupportedPoolLayout,
      );
    }
    // version 14 but the tag says 13, 16 (or 0): never assume latest (15 = v15, below)
    for (const tag of [0, 13, 16]) {
      const slots = v14Slots();
      slots.set(V14_SLOTS.POOL_HOT, word(put(0n, 112, 32, tag)));
      await expect(readPoolLayout(providerWith(14, slots), POOL)).rejects.toBeInstanceOf(
        UnsupportedPoolLayout,
      );
    }
    // an unknown pricing profile (the KEY would be at neither known slot)
    const profSlots = v14Slots();
    profSlots.set(V14_SLOTS.POOL_HOT, word(put(put(0n, 112, 32, 14), 224, 8, 9)));
    await expect(readPoolLayout(providerWith(14, profSlots), POOL)).rejects.toBeInstanceOf(
      UnsupportedPoolLayout,
    );
    // a nonzero curve-data contract version (PH_CURVE_VER): no storage-blob reader exists
    const curveSlots = v14Slots();
    curveSlots.set(V14_SLOTS.POOL_HOT, word(put(put(0n, 112, 32, 14), 216, 8, 1)));
    await expect(readPoolLayout(providerWith(14, curveSlots), POOL)).rejects.toBeInstanceOf(
      UnsupportedPoolLayout,
    );
    // a missing slot-127 impl copy: a v14 pool is a PoolProxy, so it must exist
    const noCopy = v14Slots();
    noCopy.delete(V14_SLOTS.IMPL_COPY);
    await expect(readPoolLayout(providerWith(14, noCopy), POOL)).rejects.toBeInstanceOf(
      UnsupportedPoolLayout,
    );
    // EIP-1967 impl and the proxy's slot-127 copy disagree: cross-check fails closed
    const implSlots = v14Slots();
    implSlots.set(
      0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbcn,
      word(`0x${'11'.repeat(20)}`),
    );
    implSlots.set(V14_SLOTS.IMPL_COPY, word(`0x${'22'.repeat(20)}`));
    await expect(readPoolLayout(providerWith(14, implSlots), POOL)).rejects.toBeInstanceOf(
      UnsupportedPoolLayout,
    );
    // ...and passes when they agree (the cross-check is not a source of the layout)
    implSlots.set(V14_SLOTS.IMPL_COPY, word(`0x${'11'.repeat(20)}`));
    expect((await readPoolLayout(providerWith(14, implSlots), POOL)).layout).toBe(14);
  });

  test('readPoolLayout is fresh: a v12 -> v14 flip is seen on the very next call', async () => {
    let version = 12;
    let calls = 0;
    const slots = v14Slots();
    const provider = {
      request: async ({ method, params }: { method: string; params: unknown[] }) => {
        if (method === 'eth_call') {
          calls++;
          return word(version);
        }
        if (method === 'eth_getCode') return '0x';
        return slots.get(BigInt(params[1] as string)) ?? word(0);
      },
    } as unknown as Eip1193Provider;
    expect((await readPoolLayout(provider, POOL)).layout).toBe(10);
    expect((await readPoolLayout(provider, POOL)).layout).toBe(10);
    // fresh, not cached: two reads, two version calls
    expect(calls).toBe(2);
    // the flip lands; the next read sees v14 immediately, inside any former TTL
    version = 14;
    expect((await readPoolLayout(provider, POOL)).layout).toBe(14);
    expect(calls).toBe(3);
  });

  test('an unknown layout is refused before any leg slot is read', async () => {
    await expect(readSolvencyState(providerWith(13, new Map()), POOL)).rejects.toBeInstanceOf(
      UnsupportedPoolLayout,
    );
  });

  test('re-reads before refusing (torn upgrade) and does not cache a rejection', async () => {
    // The node serves version 14 ahead of the tag on the first read, then a complete pool.
    const good = v14Slots();
    const torn = new Map(good);
    torn.set(V14_SLOTS.POOL_HOT, word(0));
    let reads = 0;
    const provider = {
      request: async ({ method, params }: { method: string; params: unknown[] }) => {
        if (method === 'eth_call') return word(14);
        if (method === 'eth_getCode') return '0x';
        reads++;
        return (reads <= 2 ? torn : good).get(BigInt(params[1] as string)) ?? word(0);
      },
    } as unknown as Eip1193Provider;
    // first detection sees tag 0, its retry sees tag 14: no refusal
    expect((await readPoolLayout(provider, POOL)).layout).toBe(14);
    // a genuinely bad pool caches nothing: a later good read stands immediately
    const bad = new Map(good);
    bad.set(V14_SLOTS.POOL_HOT, word(0));
    let fixed = false;
    const flaky = {
      request: async ({ method, params }: { method: string; params: unknown[] }) => {
        if (method === 'eth_call') return word(14);
        if (method === 'eth_getCode') return '0x';
        return (fixed ? good : bad).get(BigInt(params[1] as string)) ?? word(0);
      },
    } as unknown as Eip1193Provider;
    await expect(readPoolLayout(flaky, `0x${'dd'.repeat(20)}`)).rejects.toBeInstanceOf(
      UnsupportedPoolLayout,
    );
    fixed = true;
    expect((await readPoolLayout(flaky, `0x${'dd'.repeat(20)}`)).layout).toBe(14);
  });
});

describe('v14 leg storage decode (post-flip fixture)', () => {
  const slots = v14Slots();

  test('every token resolves to its leg by TOKEN_INDEX, and its flags are the fork word', async () => {
    for (const symbol of SYMBOLS) {
      const i = idxOf(symbol);
      const leg = await readLegV14(providerWith(14, slots), POOL, tok(i));
      expect(leg.token).toBe(tok(i));
      expect(leg.rawFlags).toBe(FLAGS[symbol]);
      expect(leg.decimals).toBe(6);
      expect(leg.reserves).toBe(BigInt(1000 + i));
      expect(leg.liabilities).toBe(BigInt(2000 + i));
      expect(leg.curveId).toBe(i + 1);
      // no leg id on the output: tokens are the key
      expect('id' in leg).toBe(false);
    }
  });

  test('flags fold to the v12 numbering with the pool-wide gates', async () => {
    const usdc = await readLegV14(providerWith(14, slots), POOL, tok(idxOf('USDC')));
    expect(usdc.rawFlags).toBe(0x03ae);
    // USDC + the closed deposit gate = the v12 word the pre-flip path returned (6906)
    expect(usdc.flags).toBe(6906);
    expect(usdc.flags).toBe(
      canonicalFlags(usdc.rawFlags, 14, { swapGated: false, depositGated: true })!,
    );
    const weth = await readLegV14(providerWith(14, slots), POOL, tok(idxOf('WETH')));
    expect(weth.rawFlags).toBe(0x008e);
  });

  test('oracle config / class head / custody / cov read the v14 words', async () => {
    const p = providerWith(14, slots);
    const usdc = tok(idxOf('USDC'));
    expect(await readOracleConfig(p, POOL, usdc)).toEqual({ lane: 7, mode: 0, quoteUnit: 1 });
    expect(await readClassHead(p, POOL, usdc)).toEqual({ family: 0, row: 0n, famRow: 0n });
    expect(await readCustody(p, POOL, usdc)).toEqual({ treasuryShares: 5n, invested: 7n });
    const cov = await readLegCov(p, POOL, usdc);
    expect(cov.flags).toBe(6906);
    expect(cov).toMatchObject({ cMinBps: expect.any(Number) });
    // the exact covBits/kneeBits the KEY carries (USDC carries KNEE_BIT)
    expect(await readLegCov(p, POOL, usdc)).toEqual({
      ...decodeCovBits(0xdead),
      ...decodeKneeBits(0x123),
      flags: 6906,
    });
  });

  test('readCurve finds the v14 blob through the page-3 curve index', async () => {
    const c = await readCurve(providerWith(14, slots), POOL, 1);
    expect(c).not.toBeNull();
    expect(c!.m).toBe(1);
    expect(c!.dispRef).toBe(500);
    expect(c!.boundaries).toEqual([10_000]);
    expect(await readCurve(providerWith(14, slots), POOL, 99)).toBeNull();
  });

  test('solvency and marks read the POOL word and the pool-resident mark store', async () => {
    const p = providerWith(14, slots);
    expect(await readSolvencyState(p, POOL)).toEqual({ lastGoodCWad: 970n * 10n ** 15n });
    const m = await readMarks(p, POOL, tok(idxOf('USDC')), 1_790_609_870);
    expect(m.ref).toBeNull();
    // lane 7 of the pool's MARKS word, through the pool's own class table
    expect(m.primary.mark1e18 > 0n).toBe(true);
    expect(m.primary.uoa).toBe(true);
    expect(m.primary.refBandBps).toBe(250); // USDC depeg code 1
    expect(m.primary.ttlSecs).toBe(600);
  });

  test('an unlisted token has no v14 leg record (loud)', async () => {
    const p = providerWith(14, slots);
    await expect(readLegV14(p, POOL, `0x${'99'.repeat(20)}`)).rejects.toThrow('not a listed leg');
  });

  test('Standard profile (1): the leg id comes from the KEY at KEY_ROOT, not TOKEN_INDEX', async () => {
    const token = tok(30);
    const id = 3;
    const s = new Map<bigint, string>();
    let pool = put(0n, ...V14_POOL.LAYOUT_TAG, 14);
    pool = put(pool, 24, 8, 1); // legCount
    pool = put(pool, 32, 8, 1); // curveCount
    pool = put(pool, 224, 8, 1); // profile = Standard
    s.set(V14_SLOTS.POOL_HOT, word(pool));
    s.set(V14_SLOTS.IMPL_COPY, word(`0x${'11'.repeat(20)}`));
    const keyRoot = BigInt(keccak256(new TextEncoder().encode(V14_KEY_ROOT_TEXT))) - 1n;
    let key = 0x002en; // flags
    key = put(key, 16, 5, 6); // decimals != 0 => listed
    key = put(key, 21, 6, id); // legId
    key = put(key, 27, 8, 7); // oracle lane
    s.set(mappingBase(token, keyRoot), word(key));
    const base = v14LegBase(id)!;
    s.set(base, word(10n | (20n << 128n)));
    s.set(base + 1n, word(10n ** 18n));
    s.set(base + 3n, word(BigInt(token)));
    const cold = v14ColdRec(id)!;
    s.set(cold, word(1n << 160n)); // curveId 1
    s.set(cold + 1n, word(0));
    s.set(cold + 3n, word(0));
    const leg = await readLegV14(providerWith(14, s), POOL, token);
    expect(leg.token).toBe(token);
    expect(leg.rawFlags).toBe(0x002e);
    expect(leg.decimals).toBe(6);
    expect(leg.reserves).toBe(10n);
    expect(leg.curveId).toBe(1);
    // unlisted: a zero KEY (decimals 0) is not a leg
    await expect(readLegV14(providerWith(14, s), POOL, `0x${'77'.repeat(20)}`)).rejects.toThrow(
      'not a listed leg',
    );
  });
});

// Extra pin: the v14 slot boxes match `LayoutV14Lib` / core `v14_gen.rs`.
describe('v14 slot constants', () => {
  test('leg tiers, cold records and page-0 boxes', () => {
    expect([v14LegBase(0), v14LegBase(11), v14LegBase(12), v14LegBase(43), v14LegBase(44)]).toEqual(
      [45n, 89n, 128n, 252n, 256n],
    );
    expect(v14LegBase(64)).toBeNull();
    expect([v14ColdRec(0), v14ColdRec(12)]).toEqual([512n, 560n]);
    expect(V14_SLOTS.TOKEN_INDEX).toBe(18n);
    expect(V14_SLOTS.MARKS).toBe(22n);
    expect(V14_SLOTS.CURVE_INDEX).toBe(496n);
    expect(V14_COLD.CURVE_ID).toEqual([0, 160, 16]);
    expect(V14_COLD.MAX_LIAB_WEIGHT_BPS).toEqual([3, 0, 16]);
  });
});

describe('v15 (storageVersion 15, tag 15): migrated pool read from chain', () => {
  /** WETH armed in C3 (seed A 1000 / LAM 40 / CAP 5 / H 2 / DZ 20000, D 5000, tD 1_765_000_000). */
  const C3_HIGH =
    ((1000n | (40n << 16n) | (5n << 24n) | (2n << 32n) | (20_000n << 40n)) << 144n) |
    (1_765_000_000n << 112n) |
    (5000n << 88n);
  /** A leg on the hi page: id 70, lane 71, token probe home 200 (TOKEN_INDEX word 6 = slot 9). */
  const HI_ID = 70;
  const HI_TOKEN = tok(199);
  /** ρ for idx 3·2^59 (~1.73e18) at L 2^100: m 3·2^61, e 26 (idx = ⌊L·m·2^e / 2^128⌋). */
  const HI_L = 1n << 100n;
  const HI_RHO = (3n << 61n) | (26n << 63n);
  const HI_IDX = 3n << 59n;
  const v15Slots = (opts: { tag?: number; profile?: number } = {}) => {
    const s = v14Slots();
    // POOL_HOT: u8 tag 15 at 112 (bits 120.. are ZACC); legCount/curveCount moved to POOL_COLD
    let pool = BigInt(s.get(V14_SLOTS.POOL_HOT)!);
    pool &= ~((0xffffffffn << 112n) | (0xffffffffffffn << 16n));
    pool |= BigInt(opts.tag ?? 15) << 112n;
    s.set(V14_SLOTS.POOL_HOT, word(pool));
    s.set(
      V15_SLOTS.POOL_COLD,
      word(put(put(put(0n, 8, 8, 14), 16, 8, 13), 64, 8, opts.profile ?? 0)),
    );
    s.set(v14ColdRec(idxOf('WETH'))! + 3n, word(C3_HIGH | 100n));
    s.set(V15_SLOTS.BUMP_AT, word(1_765_000_000n));
    s.set(V15_SLOTS.BUMP_LANES, word(1n << 7n));
    s.set(V15_SLOTS.CLS_E, word(100n | (30n << 12n)));
    s.set(V15_SLOTS.BUMP_LANES_HI, word(1n << 7n));
    // hi leg: index entry at lane 200 (word 6 -> slot 9), record and cold record on the hi pages
    s.set(9n, word(put(0n, 8 * (200 & 31), 8, HI_ID + 1)));
    const base = v15HiLegBase(HI_ID);
    let key = BigInt(FLAGS.WETH);
    key = put(key, 16, 5, 18);
    key = put(key, 21, 6, HI_ID & 63);
    key = put(key, 254, 1, 1); // leg id hi bit
    key = put(key, 27, 8, (71 & 63) | 128); // lane 71 low bits | UOA
    key = put(key, 253, 1, 1); // lane hi bit
    s.set(base, word(5n | (HI_L << 128n)));
    s.set(base + 1n, word(HI_RHO));
    s.set(base + 2n, word(key));
    s.set(base + 3n, word(BigInt(HI_TOKEN)));
    s.set(v15HiColdRec(HI_ID), word(BigInt(tok(0)) | (1n << 160n)));
    // lane 71 = hi lane 7: the lane-7 word and class table on MARKS_HI / LANE_CLS_HI
    s.set(V15_SLOTS.MARKS_HI + 1n, LANE7);
    s.set(V15_SLOTS.LANE_CLS_HI, `0x${CLS[0]}`);
    return s;
  };

  test('15/15 is a v14-record pool flagged v15; profile from POOL_COLD', async () => {
    const info = await readPoolLayout(providerWith(15, v15Slots()), POOL);
    expect(info).toMatchObject({
      storageVersion: 15,
      layoutTag: LAYOUT_TAG_V15,
      layout: 14,
      closedGates: 2,
      profile: 0,
    });
    expect(isV15Layout(info)).toBe(true);
    expect(isV15Layout(await readPoolLayout(providerWith(14, v14Slots()), POOL))).toBe(false);
  });

  test('a version and tag that disagree, or a bad POOL_COLD profile, fail closed', async () => {
    for (const [v, slots] of [
      [15, v15Slots({ tag: 14 })],
      [14, v15Slots()],
      [15, v14Slots()],
      [15, v15Slots({ profile: 2 })],
    ] as const)
      await expect(readPoolLayout(providerWith(v, slots), POOL)).rejects.toBeInstanceOf(
        UnsupportedPoolLayout,
      );
  });

  test('impactC3: whole word on v15, bits >= 88 cleared on v14', async () => {
    const weth = tok(idxOf('WETH'));
    const v15 = await readLegV14(providerWith(15, v15Slots()), POOL, weth);
    expect(v15.impactC3).toBe(C3_HIGH | 100n);
    expect(v15.maxLiabWeightBps).toBe(100);
    const s14 = v14Slots();
    s14.set(v14ColdRec(idxOf('WETH'))! + 3n, word(C3_HIGH | 100n));
    expect((await readLegV14(providerWith(14, s14), POOL, weth)).impactC3).toBe(100n);
  });

  test('readBumpState: S_BUMP_* + LANE_CLS and the hi lanes on v15, null on v14', async () => {
    expect(await readBumpState(providerWith(15, v15Slots()), POOL)).toEqual({
      at: 1_765_000_000n,
      lanes: 1n << 7n,
      entries: 100n | (30n << 12n),
      laneCls: BigInt(`0x${CLS[0]}`),
      lanesHi: 1n << 7n,
      laneClsHi: BigInt(`0x${CLS[0]}`),
    });
    expect(await readBumpState(providerWith(14, v14Slots()), POOL)).toBeNull();
  });

  test('a leg past id 64: 256-lane index, hi record, rho index, lane past 64', async () => {
    const p = providerWith(15, v15Slots());
    const leg = await readLegV14(p, POOL, HI_TOKEN);
    expect(leg).toMatchObject({
      token: HI_TOKEN,
      reserves: 5n,
      liabilities: HI_L,
      liquidityIndexWad: HI_IDX,
      lane: 71,
      decimals: 18,
    });
    expect(await readOracleConfig(p, POOL, HI_TOKEN)).toEqual({ lane: 71, mode: 0, quoteUnit: 1 });
    // lane 71 reads MARKS_HI / LANE_CLS_HI exactly as lane 7 reads MARKS / LANE_CLS
    expect(await readMarks(p, POOL, HI_TOKEN, 1_790_609_870)).toEqual(
      await readMarks(p, POOL, tok(idxOf('WETH')), 1_790_609_870),
    );
    // the v14 records still read on v15 (ids < 64, 128-lane words 0..3 of the 256-lane index)
    expect((await readLegV14(p, POOL, tok(idxOf('USDC')))).liquidityIndexWad).toBe(
      idxOfRho(10n ** 18n, 2000n),
    );
  });

  test('idxOfRho mirrors LayoutV14Lib.idxOf (L0 tag, e < 128, e >= 128)', () => {
    expect(idxOfRho((1n << 71n) | 5n, 0n)).toBe(5n);
    expect(idxOfRho(HI_RHO, HI_L)).toBe(HI_IDX);
    expect(idxOfRho(1n | (130n << 63n), 3n)).toBe(12n);
  });

  test('hashed hi roots derive from their texts', () => {
    const root = (t: string) => (BigInt(keccak256(new TextEncoder().encode(t))) >> 128n) & ~127n;
    expect(V15_SLOTS.HI as bigint).toBe(root(V15_HI_TEXT));
    expect(V15_SLOTS.COLD_HI as bigint).toBe(root(V15_COLD_HI_TEXT));
  });
});
