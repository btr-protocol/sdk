/**
 * `getPoolData` layout transparency: one method, one response shape, `poolVersion` on the output,
 * and flags in the canonical v12 numbering on both layouts. v12 and v14 pools side by side.
 *
 * The Multicall3 aggregate3 result is built by hand (encodeAbiParameters) so no RPC is involved.
 */
import { describe, expect, test } from 'bun:test';
import { POOL_ABI } from '../abis/Pool';
import { encodeAbiParameters } from '../eth/abi';
import type { Address, Eip1193Provider } from '../eth/types';
import { getAsset, getPoolData } from './index';
import { V14_POOL, V14_SLOTS } from './layout.v14.generated';
import { UnsupportedPoolLayout } from './storage';

const word = (v: bigint | number | string) =>
  `0x${BigInt(v).toString(16).padStart(64, '0')}` as const;
const put = (w: bigint, off: number, width: number, v: bigint | number) =>
  w | (BigInt(v) << BigInt(off));

const A = `0x${'a1'.repeat(20)}` as Address; // v12
const B = `0x${'b2'.repeat(20)}` as Address; // v14

const getAssetAbi = POOL_ABI.find(
  (e): e is Extract<(typeof POOL_ABI)[number], { name: string }> =>
    'name' in e && (e as { name?: string }).name === 'getAsset',
)!;
const getAssetOutputs = (
  getAssetAbi as unknown as { outputs: Parameters<typeof encodeAbiParameters>[0] }
).outputs;

const asset = (overrides: Record<string, unknown> = {}) => ({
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
  ...overrides,
});

/** aggregate3 return for one pool's `[getAsset, getCoverageRatio]` × N assets. */
function agg3(assets: ReturnType<typeof asset>[], coverage: bigint[]): string {
  const legs = assets.flatMap((a, i) => [
    { s: true, r: encodeAbiParameters(getAssetOutputs, [a]) },
    { s: true, r: encodeAbiParameters([{ type: 'uint256' }], [coverage[i]]) },
  ]);
  return encodeAbiParameters(
    [
      {
        type: 'tuple[]',
        components: [
          { name: 's', type: 'bool' },
          { name: 'r', type: 'bytes' },
        ],
      },
    ],
    [legs],
  );
}

interface PoolMock {
  version: number;
  slots: Map<bigint, string>;
}

function provider(pools: Map<string, PoolMock>, aggs: string[]): Eip1193Provider {
  let agg = 0;
  return {
    request: async ({ method, params }: { method: string; params: unknown[] }) => {
      if (method === 'eth_getCode') return '0x01';
      if (method === 'eth_blockNumber') return '0x1';
      if (method === 'eth_getStorageAt') {
        const to = (params[0] as string).toLowerCase();
        return pools.get(to)?.slots.get(BigInt(params[1] as string)) ?? word(0);
      }
      const tx = params[0] as { to: string; data: string };
      if (tx.data === '0x403ebd03') {
        const p = pools.get(tx.to.toLowerCase());
        if (!p) throw new Error(`no mock for ${tx.to}`);
        return word(p.version);
      }
      return aggs[agg++];
    },
  } as unknown as Eip1193Provider;
}

const v14Slots = (): Map<bigint, string> => {
  let pool = put(0n, ...V14_POOL.LAYOUT_TAG, 14);
  pool = put(pool, 24, 8, 1);
  pool = put(pool, 32, 8, 1);
  pool = put(pool, 0, 8, 2); // deposit gate closed
  return new Map<bigint, string>([
    [V14_SLOTS.POOL_HOT, word(pool)],
    [V14_SLOTS.IMPL_COPY, word(`0x${'11'.repeat(20)}`)],
  ]);
};

const TOKENS = [{ address: `0x${'01'.repeat(20)}` as Address, symbol: 'X', name: 'X' }];

describe('getPoolData layout transparency', () => {
  test('v12 pool: poolVersion 12, flags unchanged', async () => {
    const p = provider(new Map([[A.toLowerCase(), { version: 12, slots: new Map() }]]), [
      agg3([asset()], [500n]),
    ]);
    const data = await getPoolData(p, A, TOKENS, 'core');
    expect(data.poolVersion).toBe(12);
    expect(data.assets[0]!.poolVersion).toBe(12);
    expect(data.assets[0]!.flags).toBe(0x002e);
    expect(data.assets[0]!.coverage).toBe(500n);
  });

  test('v14 pool: poolVersion 14, flags folded with the pool-wide gates', async () => {
    const p = provider(new Map([[B.toLowerCase(), { version: 14, slots: v14Slots() }]]), [
      agg3([asset({ flags: 0x03ae })], [700n]),
    ]);
    const data = await getPoolData(p, B, TOKENS, 'core');
    expect(data.poolVersion).toBe(14);
    expect(data.assets[0]!.poolVersion).toBe(14);
    expect(data.assets[0]!.flags).toBe(0x1afa); // 0x03ae (v13) folded with deposit gate closed
    // the same shape as the v12 read
    expect(Object.keys(data.assets[0]!).sort()).toEqual(
      [
        'coverage',
        'decimals',
        'flags',
        'liabilities',
        'name',
        'poolVersion',
        'reserves',
        'symbol',
        'token',
      ].sort(),
    );
  });

  test('v12 and v14 pools side by side: per-pool detection, no global state', async () => {
    const p = provider(
      new Map([
        [A.toLowerCase(), { version: 12, slots: new Map() }],
        [B.toLowerCase(), { version: 14, slots: v14Slots() }],
      ]),
      [agg3([asset({ flags: 0x008e })], [1n]), agg3([asset({ flags: 0x008e })], [2n])],
    );
    const a = await getPoolData(p, A, TOKENS, 'a');
    const b = await getPoolData(p, B, TOKENS, 'b');
    expect(a.poolVersion).toBe(12);
    expect(b.poolVersion).toBe(14);
    expect(a.assets[0]!.flags).toBe(0x008e);
    expect(b.assets[0]!.flags).toBe(0x0af0); // 0x008e (v13) folded with deposit gate closed
  });

  test('S2 getPoolData: a flip inside the batch retries and never folds the pre-flip word', async () => {
    let version = 12;
    let agg = 0;
    const slots = v14Slots();
    const aggs = [
      agg3([asset({ flags: 0x002e })], [1n]), // produced under v12
      agg3([asset({ flags: 0x03ae })], [2n]), // produced under v14
    ];
    const p = {
      request: async ({ method, params }: { method: string; params: unknown[] }) => {
        if (method === 'eth_getCode') return '0x01';
        if (method === 'eth_blockNumber') return '0x1';
        if (method === 'eth_getStorageAt') return slots.get(BigInt(params[1] as string)) ?? word(0);
        const tx = params[0] as { data: string };
        if (tx.data === '0x403ebd03') return word(version);
        const r = aggs[agg++]!;
        version = 14; // the flip lands after the batch is computed
        return r;
      },
    } as unknown as Eip1193Provider;
    const d = await getPoolData(p, B, TOKENS, 'x');
    expect(d.poolVersion).toBe(14);
    // the second (post-flip) batch, folded as v13: 0x03ae -> 0x1afa; the v12 `0x2e` is discarded
    expect(d.assets[0]!.flags).toBe(0x1afa);
    expect(agg).toBe(2);
  });

  test('S2 getAsset: a flip inside the ABI call retries and folds only the post-flip word', async () => {
    let version = 12;
    let calls = 0;
    const slots = v14Slots();
    const p = {
      request: async ({ method, params }: { method: string; params: unknown[] }) => {
        if (method === 'eth_getCode') return '0x01';
        if (method === 'eth_blockNumber') return '0x1';
        if (method === 'eth_getStorageAt') return slots.get(BigInt(params[1] as string)) ?? word(0);
        const tx = params[0] as { data: string };
        if (tx.data === '0x403ebd03') return word(version);
        const flags = calls++ === 0 ? 0x002e : 0x03ae;
        version = 14;
        return encodeAbiParameters(getAssetOutputs, [asset({ flags })]);
      },
    } as unknown as Eip1193Provider;
    const a = await getAsset(p, B, TOKENS[0]!.address);
    expect(a.flags).toBe(0x1afa);
    expect(calls).toBe(2);
  });

  test('an unknown storageVersion throws (never guess): 0, 13, 15', async () => {
    for (const version of [0, 13, 15]) {
      const p = provider(new Map([[A.toLowerCase(), { version, slots: new Map() }]]), [
        agg3([asset()], [1n]),
      ]);
      await expect(getPoolData(p, A, TOKENS, 'x')).rejects.toBeInstanceOf(UnsupportedPoolLayout);
    }
  });
});
