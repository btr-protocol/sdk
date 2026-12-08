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
import { pinBlock as pinProvider } from './lpValue';
import {
  BOOKEND_ATTEMPTS,
  UnsupportedPoolLayout,
  mappingBase,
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
    // version 14 but the tag says 13 (or 0): never assume latest
    for (const tag of [0, 13, 15]) {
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

/**
 * Every exported per-leg reader goes through ONE bookended, block-pinned read (`readBookended`):
 * pin a block, detect the layout at it, read the data at it, re-detect at it. Regression for the
 * helpers that detected once at `latest` and then read their words at another block (or `latest`).
 */
describe('bookended, block-pinned per-leg reads', () => {
  const PIN = '0x2a';
  const TOKEN = tok(idxOf('WETH'));

  /** v14 storage served per block tag; records every tag and counts `storageVersion()` calls. */
  function recording(opts: {
    head?: string | null;
    version?: () => number;
  }): Eip1193Provider & { tags: string[]; versionCalls: number } {
    const slots = v14Slots();
    const rec = { tags: [] as string[], versionCalls: 0 };
    return Object.assign(rec, {
      request: async ({ method, params }: { method: string; params: unknown[] }) => {
        if (method === 'eth_blockNumber') {
          if (opts.head === null)
            throw Object.assign(new Error('no such method'), { code: -32601 });
          return opts.head ?? PIN;
        }
        rec.tags.push(String(params[params.length - 1]));
        if (method === 'eth_call') {
          // only the pool answers `storageVersion()`; an impl `classes()` call is not a bookend
          if ((params[0] as { to: string }).to !== POOL) return '0x';
          rec.versionCalls++;
          return word(opts.version ? opts.version() : 14);
        }
        if (method === 'eth_getCode') return '0x';
        return slots.get(BigInt(params[1] as string)) ?? word(0);
      },
    }) as unknown as Eip1193Provider & { tags: string[]; versionCalls: number };
  }

  const helpers: Array<[string, (p: Eip1193Provider) => Promise<unknown>]> = [
    ['readLegV14', (p) => readLegV14(p, POOL, TOKEN)],
    ['readMarks', (p) => readMarks(p, POOL, TOKEN, 1_800_000_000)],
    ['readLegCov', (p) => readLegCov(p, POOL, TOKEN)],
    ['readCurve', (p) => readCurve(p, POOL, 2)],
    ['readClassHead', (p) => readClassHead(p, POOL, TOKEN)],
    ['readCustody', (p) => readCustody(p, POOL, TOKEN)],
    ['readPoolGates', (p) => readPoolGates(p, POOL)],
    ['readOracleConfig', (p) => readOracleConfig(p, POOL, TOKEN)],
    ['readSolvencyState', (p) => readSolvencyState(p, POOL)],
  ];

  for (const [name, call] of helpers) {
    test(`${name}: every word at the ONE pinned block, layout read before AND after`, async () => {
      const p = recording({});
      await call(p);
      expect(p.tags.length).toBeGreaterThan(2);
      expect(new Set(p.tags)).toEqual(new Set([PIN]));
      expect(p.versionCalls).toBe(2);
    });

    test(`${name}: a v12 -> v14 flip between the bookends is retried, never served`, async () => {
      // Unpinnable provider (no eth_blockNumber): every read is `latest`, so only the after-bookend
      // catches a flip. The first detection sees v12, everything after sees v14.
      let n = 0;
      const p = recording({ head: null, version: () => (n++ === 0 ? 12 : 14) });
      const flipped = await call(p);
      const clean = await call(recording({}));
      expect(flipped).toEqual(clean);
      // attempt 1: before (12) + after (14); attempt 2: before + after (14)
      expect(p.versionCalls).toBe(4);
    });

    test(`${name}: a layout that keeps moving fails closed after BOOKEND_ATTEMPTS`, async () => {
      let n = 0;
      const p = recording({ head: null, version: () => (n++ % 2 === 0 ? 12 : 14) });
      await expect(call(p)).rejects.toThrow('pool layout moved during the read');
      expect(p.versionCalls).toBe(2 * BOOKEND_ATTEMPTS);
    });
  }

  test('readCurve: index, header and segments at one block (the v14 blob read is pinned too)', async () => {
    const p = recording({});
    expect(await readCurve(p, POOL, 2)).not.toBeNull();
    expect(new Set(p.tags)).toEqual(new Set([PIN]));
  });

  test('an outer pinned provider (readLegLpValues) is honoured, not fought: one tag end to end', async () => {
    // The node's head has moved on (0x99); the lpValue pin wrapper must answer its own block, so the
    // bookend pins 0x2a and the wrapper never sees a foreign tag (it throws on one).
    const inner = recording({ head: '0x99' });
    const at = pinProvider(inner, 0x2a);
    for (const [, call] of helpers) await call(at);
    expect(new Set(inner.tags)).toEqual(new Set([PIN]));
  });

  test('a read failing under a STABLE layout surfaces its own error (no retry)', async () => {
    const p = recording({});
    await expect(readLegV14(p, POOL, `0x${'77'.repeat(20)}`)).rejects.toThrow('not a listed leg');
    expect(p.versionCalls).toBe(2);
  });
});
