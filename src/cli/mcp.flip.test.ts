/**
 * The MCP server's v14 flip contract, driven the way a client drives it: one `tools/call` per
 * phase against a fake data edge (summary + registry) and a fake JSON-RPC relay answering the
 * chain from the same fixtures the storage suites use (`storage.test.ts` wire-3 words,
 * `layout.v14.test.ts` slot packing).
 *
 * - v12: the `pools` tool prices an LP position through the v12 layout; the value comes from the
 *   impl's P8 lane word.
 * - flipped to v14 at the SAME proxy (`storageVersion` 14 + slot-5 tag 14, impl copy): the next
 *   tool call re-detects from chain and prices through the v14 words — a different, correct
 *   value, never the stale v12 decode.
 * - an unknown version (15): fail closed. No position is served (`-`, not a stale number): the
 *   layout is refused before any getAsset data or leg slot is read.
 */
import { expect, test } from 'bun:test';
import { POOL_ABI } from '../abis/Pool.js';
import { encodeAbiParameters, encodeFn } from '../eth/abi.js';
import type { Address, Hex } from '../eth/types.js';
import {
  LAYOUT_TAG_V14,
  POOL_VERSION_V14,
  V14_POOL,
  V14_SLOTS,
  v14ColdRec,
  v14LegBase,
} from '../pool/layout.v14.generated.js';
import {
  POOL_STORAGE_V10,
  decodeP8Classes,
  decodeStoreWord,
  mappingBase,
  p8StoreWord,
  p8TierSlot,
} from '../pool/storage.js';
import type { RegistryOpts } from '../venues/live.js';
import { DASH, usd } from './fmt.js';
import { handle } from './mcp.js';

const word = (v: bigint | number | string) =>
  `0x${BigInt(v).toString(16).padStart(64, '0')}` as Hex;
const put = (w: bigint, off: number, width: number, v: bigint | number) =>
  w | (BigInt(v) << BigInt(off));

const POOL = `0x${'aa'.repeat(20)}` as Address;
const TOK = `0x${'bb'.repeat(20)}` as Address;
const USER = `0x${'77'.repeat(20)}` as Address;
const IMPL = `0x${'11'.repeat(20)}` as Address;
const LP = `0x${'ee'.repeat(20)}` as Address;
const CHAIN = 143;

/** The P8 wire-3 class table and lane words dumped from dex-evm (`storage.test.ts`'s fixtures):
 * `classes()` answers [laneCls, clsA, clsB, storeId]. */
const CLS_LANES = '000000000000000000000000000000000000000000000000000000000a692249';
const CLS_A = '000000000500323fc0000a00647f80002581909600007d03212c0000500323fc';
const CLS_B = '00000000000000000000000000000000000000000000280191fe0000500323fc';
const CLS_STORE_ID = 'b340a27964fe4fd09a521888b3a074561a8e117aec49ff9afef7628d2931572a';
/** Lane word per store: the v12 phase reads P1 off the impl, the v14 phase the same-lane word in
 * the pool's own store — a different mark, so the two layouts are told apart by the answer. */
const P1 = '0xaaea26c01c00282cffcb6afc00282fb1b967fc00282d043c0af800283474bb55' as Hex;
const P0 = '0xaaea26c01c002823bc223484000023bc2d931c002823bc22340c03ffe3bc16d6' as Hex;
const NOW = 1_790_609_870;

const getAssetAbi = POOL_ABI.find(
  (e): e is Extract<(typeof POOL_ABI)[number], { name: string }> =>
    'name' in e && (e as { name?: string }).name === 'getAsset',
)!;
const getAssetOutputs = (
  getAssetAbi as unknown as { outputs: Parameters<typeof encodeAbiParameters>[0] }
).outputs;

const SEL = {
  version: '0x403ebd03',
  classes: '0x31e77853',
  getAsset: encodeFn({ abi: POOL_ABI, functionName: 'getAsset', args: [TOK] }).slice(0, 10),
  lpToken: encodeFn({ abi: POOL_ABI, functionName: 'lpToken', args: [TOK] }).slice(0, 10),
  lpBalance: encodeFn({ abi: POOL_ABI, functionName: 'getLPBalance', args: [USER, TOK] }).slice(
    0,
    10,
  ),
};

/** One `getAsset` answer: a listed leg, index 1e18, 6 decimals, v13-raw flags 0x002e. */
const getAssetData = encodeAbiParameters(getAssetOutputs, [
  {
    reserves: 1_000n,
    liabilities: 2_000n,
    anchor: `0x${'00'.repeat(20)}`,
    minLiquidity: 10n,
    liquidityIndexWad: 10n ** 18n,
    minDispersionPbps: 1000,
    curveId: 1,
    minFeePbps: 5,
    vegaBps: 700,
    depositCapCode: 0xffff,
    decimals: 6,
    deadSeedPow10: 3,
    flags: 0x002e,
    maxLiabWeightBps: 100,
    oracleBits: 7,
    covBits: 0xdead,
    kneeBits: 0x123,
  },
]);

/** The pool's storage per phase. v12 keeps its marks on the impl (ERC-1967 slot); v14 carries the
 * slot-5 POOL word (tag 14, profile 0, both gates open), the slot-127 impl copy, TOKEN_INDEX, the
 * leg's words and the pool-resident mark store. */
function slots(phase: 'v12' | 'v14'): Map<bigint, string> {
  const s = new Map<bigint, string>();
  s.set(0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbcn, word(IMPL));
  if (phase === 'v12') {
    // slot 2 of the Asset record: oracleBits lane 7, no UOA bit, no depeg code
    s.set(mappingBase(TOK, POOL_STORAGE_V10.unlisted) + 2n, word(put(0n, 216, 8, 7)));
    s.set(p8TierSlot(1, 7, 3), P1);
    return s;
  }
  let pool = put(0n, ...V14_POOL.LAYOUT_TAG, LAYOUT_TAG_V14);
  pool = put(pool, 24, 8, 1); // legCount
  pool = put(pool, 32, 8, 1); // curveCount
  pool = put(pool, 168, 40, 970_000_000n); // lastGoodCWad9
  s.set(V14_SLOTS.POOL_HOT, word(pool));
  s.set(V14_SLOTS.IMPL_COPY, word(IMPL));
  // TOKEN_INDEX: entry id 0 + 1 at the token's probe lane
  const j = Number(BigInt(TOK) & 127n);
  s.set(V14_SLOTS.TOKEN_INDEX + BigInt(j >> 5), word(put(0n, 8 * (j & 31), 8, 1)));
  const base = v14LegBase(0)!;
  const cold = v14ColdRec(0)!;
  s.set(base, word(1_000n | (2_000n << 128n))); // BOOK
  s.set(base + 1n, word(10n ** 18n)); // DYN: liquidityIndexWad
  let key = 0x002en; // raw v13 flags
  key = put(key, 16, 5, 6); // decimals
  key = put(key, 21, 6, 0); // leg id
  key = put(key, 27, 8, 7); // lane 7, no UOA, no INTERNAL: a USD mark
  s.set(base + 2n, word(key)); // KEY
  s.set(base + 3n, word(BigInt(TOK))); // TOKEN
  s.set(cold, word(0n));
  s.set(cold + 1n, word(5));
  s.set(cold + 3n, word(100));
  s.set(V14_SLOTS.MARKS + 1n, P0); // lane 7's word, pool-resident
  s.set(V14_SLOTS.LANE_CLS, `0x${CLS_LANES}`);
  s.set(V14_SLOTS.CLS_A, `0x${CLS_A}`);
  s.set(V14_SLOTS.CLS_B, `0x${CLS_B}`);
  return s;
}

type Phase = { version: number; phase: 'v12' | 'v14' | 'unknown' };
type Reads = { getAsset: number; slots: number };

/** The fake edge: summary + registry over HTTP, the chain over JSON-RPC. `state` flips the pool;
 * `reads` counts the data reads fail-closed must prevent. */
function fakeEdge(state: Phase, reads: Reads): typeof fetch {
  const json = (v: unknown) =>
    new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
  const rpc = async (body: unknown): Promise<unknown> => {
    const one = async (r: {
      id: number | string;
      method: string;
      params: unknown[];
    }): Promise<{ jsonrpc: '2.0'; id: number | string; result: unknown }> => {
      const { method, params } = r;
      const result =
        method === 'eth_chainId'
          ? `0x${CHAIN.toString(16)}`
          : method === 'eth_blockNumber'
            ? '0x10'
            : method === 'eth_getBlockByNumber'
              ? { timestamp: `0x${NOW.toString(16)}` }
              : method === 'eth_getStorageAt'
                ? slot(params)
                : ethCall(params);
      return { jsonrpc: '2.0', id: r.id, result };
    };
    const slot = (params: unknown[]): string => {
      reads.slots++;
      const s =
        state.phase === 'unknown' ? new Map<bigint, string>() : slots(state.phase as 'v12' | 'v14');
      return s.get(BigInt(params[1] as string)) ?? word(0);
    };
    const ethCall = (params: unknown[]): string => {
      const { to, data } = params[0] as { to: Address; data: string };
      const hit = (sel: string) => to.toLowerCase() === POOL && data.startsWith(sel);
      if (data === SEL.version) return word(state.version);
      if (to.toLowerCase() === IMPL && data === SEL.classes)
        return `0x${CLS_LANES}${CLS_A}${CLS_B}${CLS_STORE_ID}`;
      if (hit(SEL.getAsset)) {
        reads.getAsset++;
        return getAssetData;
      }
      if (hit(SEL.lpToken)) return word(LP);
      if (hit(SEL.lpBalance)) return word(2_000_000_000n); // 2000 receipt units at 6 decimals
      throw new Error(`fake relay: unexpected eth_call ${data}`);
    };
    return Array.isArray(body)
      ? await Promise.all(body.map((r) => one(r as never)))
      : await one(body as never);
  };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/v1/rpc')) return json(await rpc(JSON.parse(String(init?.body))));
    if (url.includes('/v1/summary'))
      return json({
        chainId: CHAIN,
        window: '24h',
        pools: [
          {
            tag: 'core',
            address: POOL,
            status: 'live',
            apy: 0.05,
            tvlUsd: 1_000_000,
            volumeUsd: 10_000,
            assets: [{ symbol: 'USDC', apy: 0.05, tvlUsd: 500_000, volumeUsd: 5_000 }],
          },
        ],
      });
    if (url.includes('/v1/registry'))
      return json({
        chainId: CHAIN,
        contracts: {},
        tokens: { USDC: TOK },
        pools: [{ tag: 'core', address: POOL, symbols: ['USDC'], status: 'live' }],
      });
    throw new Error(`fake edge: unexpected ${url}`);
  }) as unknown as typeof fetch;
}

const callPools = (o: RegistryOpts) =>
  handle(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'pools', arguments: { chain: CHAIN, address: USER } },
    },
    o,
  );

/** The position string the `pools` tool renders for one leg: `$V <tok> USDC`. */
const posCell = (mark1e18: bigint) => `${usd((2000 * Number(mark1e18)) / 1e18)} 2000 USDC`;

test('mcp pools tool: a v12 -> v14 flip re-detects the layout from chain; unknown fails closed', async () => {
  const state: Phase = { version: 12, phase: 'v12' };
  const reads: Reads = { getAsset: 0, slots: 0 };
  const o: RegistryOpts = {
    trustLive: true,
    base: 'http://edge.test',
    fetch: fakeEdge(state, reads),
  };

  // v12: priced through the impl's P8 lane word.
  const cls = decodeP8Classes(`0x${CLS_LANES}${CLS_A}${CLS_B}${CLS_STORE_ID}`, 3)!;
  const v12Mark = decodeStoreWord(
    p8StoreWord(P1, null, 7, cls, NOW),
    { internal: false, uoa: false, refBandBps: 0 },
    3,
  ).primary;
  let r = (await callPools(o)) as { result: { content: { text: string }[] } };
  const v12Row = JSON.parse(r.result.content[0]!.text).pools[0];
  expect(v12Row.assets[0].position).toBe(posCell(v12Mark.mark1e18));
  expect(reads.slots).toBeGreaterThan(0);

  // The flip: same proxy, storageVersion 14 + slot-5 tag 14. The next tool call prices through
  // the pool-resident v14 store word — a different value, so a stale v12 decode cannot pass.
  state.version = POOL_VERSION_V14;
  state.phase = 'v14';
  const v14Cls = {
    laneCls: BigInt(`0x${CLS_LANES}`),
    clsA: BigInt(`0x${CLS_A}`),
    clsB: BigInt(`0x${CLS_B}`),
  };
  const fine = ((v14Cls.laneCls >> BigInt(192 + 7)) & 1n) !== 0n;
  const v14Mark = decodeStoreWord(
    p8StoreWord(P0, null, 7, v14Cls, NOW, 3, fine),
    { internal: false, uoa: false, refBandBps: 0 },
    3,
  ).primary;
  expect(v14Mark.mark1e18).not.toBe(v12Mark.mark1e18);
  r = (await callPools(o)) as typeof r;
  const v14Row = JSON.parse(r.result.content[0]!.text).pools[0];
  expect(v14Row.assets[0].position).toBe(posCell(v14Mark.mark1e18));
  expect(v14Row.assets[0].position).not.toBe(posCell(v12Mark.mark1e18));

  // An unknown version fails closed: no position is served, stale or otherwise, and no data read
  // happens after the refused detection.
  state.version = 15;
  state.phase = 'unknown';
  const readsBefore: Reads = { ...reads };
  r = (await callPools(o)) as typeof r;
  const unknownRow = JSON.parse(r.result.content[0]!.text).pools[0];
  expect(unknownRow.assets[0].position).toBe(DASH);
  expect(unknownRow.position).toBe(DASH);
  expect(reads.getAsset).toBe(readsBefore.getAsset);
  expect(reads.slots).toBe(readsBefore.slots);
});
