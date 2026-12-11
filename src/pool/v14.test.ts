/**
 * v14 surface, offline: the Swap14 decoder against a real Monad log (test/fixtures/swap14-monad.json,
 * fetched with eth_getLogs from the live pool), the 8-field LiabilitySwapped, the v14 flag layout
 * and `canSwap`, version -> generation, and the live readers against a mocked pool.
 */
import { describe, expect, test } from 'bun:test';
import lock from '../../abis.lock.json' with { type: 'json' };
import fixture from '../../test/fixtures/swap14-monad.json' with { type: 'json' };
import { POOL_ABI } from '../abis/Pool.js';
import { ABI_GENERATION, abiGenerationOf } from '../abis/generation.js';
import { abiHash } from '../abis/hash.js';
import { FLAGS_V13, FLAGS_V14 } from '../abis/solidity.generated.js';
import {
  type AbiEvent,
  type AbiFunction,
  encodeAbiParameters,
  getEventSignature,
  getFunctionSignature,
  getSelector,
} from '../eth/abi.js';
import { keccak256Input } from '../eth/index.js';
import type { Address, Eip1193Provider, Hex } from '../eth/types.js';
import {
  LIABILITY_SWAPPED_TOPIC,
  SWAP14_TOPIC,
  decodeLiabilitySwapped,
  decodeSwap14,
  isSwap14,
} from './events.js';
import { POOL_HALT_V14, canSwap, legFlagsV14 } from './flags.js';
import { readLegMap, readPoolAbi, readSwapGates, resolveSwap14 } from './v14.js';

const log = fixture.log as { topics: Hex[]; data: Hex };
const event = (name: string) =>
  (POOL_ABI as readonly { type?: string; name?: string }[]).find(
    (e) => e.type === 'event' && e.name === name,
  ) as AbiEvent;

describe('Swap14', () => {
  test('topic0 is the task-stated hash and the POOL_ABI event', () => {
    expect(SWAP14_TOPIC).toBe('0x96c3a6c09c5a91af00232ff703a7dfa0aa217c7af407accc8cfdb779498104d3');
    const e = event('Swap14');
    expect(keccak256Input(getEventSignature(e))).toBe(SWAP14_TOPIC);
    expect(e.inputs?.every((i) => !i.indexed)).toBe(true);
  });

  test('decodes the real Monad log (USDC -> AUSD, block 0x7b8e5f1)', () => {
    expect(isSwap14(log)).toBe(true);
    const s = decodeSwap14(log);
    expect(s).toEqual({
      sender: '0x8f1eDa121c4bcd104d09A2B172daB1cFC8CA7A05',
      recipient: '0x8f1eDa121c4bcd104d09A2B172daB1cFC8CA7A05',
      inId: 0,
      outId: 4,
      spreadPbps: 230,
      amountIn: 135227440n,
      amountOut: 135230928n,
      protoFee: 1555n,
      lpFee: 13999n,
      markPrice: 1000172325112255550n,
      midPrice: 1000165323954987865n,
      covToll: 3043n,
    });
    const legs = {
      epoch: fixture.legs.epoch,
      tokenOf: new Map(
        Object.entries(fixture.legs.tokenOf).map(([k, v]) => [Number(k), v as Address]),
      ),
      idOf: new Map(
        Object.entries(fixture.legs.tokenOf).map(([k, v]) => [v.toLowerCase(), Number(k)]),
      ),
    };
    const r = resolveSwap14(s, legs);
    expect(r.tokenIn).toBe('0x754704Bc059F8C67012fEd69BC8A327a5aafb603');
    expect(r.tokenOut).toBe('0x00000000eFE302BEAA2b3e6e1b18d08D69a9012a');
    expect(() => resolveSwap14({ ...s, outId: 63 }, legs)).toThrow('leg id 63');
  });

  test('refuses another topic, an indexed topic or a short data word', () => {
    expect(() => decodeSwap14({ ...log, topics: [LIABILITY_SWAPPED_TOPIC] })).toThrow(
      'not a Swap14',
    );
    expect(() => decodeSwap14({ ...log, topics: [SWAP14_TOPIC, SWAP14_TOPIC] })).toThrow(
      'not a Swap14',
    );
    expect(() => decodeSwap14({ ...log, data: log.data.slice(0, -64) as Hex })).toThrow('6 words');
  });
});

describe('LiabilitySwapped (v14, 8 fields)', () => {
  test('POOL_ABI carries the 8-field event and its topic', () => {
    const e = event('LiabilitySwapped');
    expect(e.inputs?.map((i) => [i.name, i.type, !!i.indexed])).toEqual([
      ['sender', 'address', true],
      ['tokenIn', 'address', true],
      ['tokenOut', 'address', true],
      ['lpAmountIn', 'uint256', false],
      ['lpAmountOut', 'uint256', false],
      ['haircut', 'uint256', false],
      ['fees', 'uint256', false],
      ['tolls', 'uint256', false],
    ]);
    expect(keccak256Input(getEventSignature(e))).toBe(LIABILITY_SWAPPED_TOPIC);
  });

  test('decodes topics and data; refuses a short body', () => {
    const a = (x: string) => `0x${x.repeat(40)}` as Address;
    const t = (x: Address) => `0x${x.slice(2).padStart(64, '0')}` as Hex;
    const data = encodeAbiParameters(
      Array.from({ length: 5 }, () => ({ type: 'uint256' })),
      [1n, 2n, 3n, 4n, 5n],
    );
    const raw = { topics: [LIABILITY_SWAPPED_TOPIC, t(a('1')), t(a('2')), t(a('3'))], data };
    const d = decodeLiabilitySwapped(raw);
    expect(d.tokenIn.toLowerCase()).toBe(a('2'));
    expect([d.lpAmountIn, d.lpAmountOut, d.haircut, d.fees, d.tolls]).toEqual([1n, 2n, 3n, 4n, 5n]);
    expect(() => decodeLiabilitySwapped({ ...raw, data: data.slice(0, -64) as Hex })).toThrow(
      '5 words',
    );
  });

  test('the removed v12 Swapped event is not in the v14 ABI', () => {
    expect(event('Swapped')).toBeUndefined();
  });
});

describe('v14 flags', () => {
  test('FLAGS_V14 is the v14 layout (dex-evm PoolConstantsLib:10-129)', () => {
    expect(FLAGS_V14).toMatchObject({
      HALT_BIT: 1,
      SWAP_ENABLED_BIT: 2,
      FLASH_ENABLED_BIT: 4,
      COOP_ENABLED_BIT: 8,
      STALE_GRACE_BIT: 16,
      PEGGED_BIT: 32,
      TOKEN_EXOTIC_BIT: 64,
      CLASS_ROWS_BIT: 128,
      KNEE_BIT: 256,
      DEPEG_SHIFT: 9,
      DEPEG_MASK: 0xf << 9,
      GATE_SWAPS: 1,
      GATE_DEPOSITS: 2,
    });
    expect(FLAGS_V13).toBe(FLAGS_V14);
  });

  test('legFlagsV14 names every bit and refuses an undefined one', () => {
    expect(legFlagsV14(2 | 4 | 32 | (3 << 9))).toMatchObject({
      halted: false,
      swapEnabled: true,
      flashEnabled: true,
      pegged: true,
      depegCode: 3,
    });
    expect(() => legFlagsV14(1 << 13)).toThrow('not a v14 flags word');
  });

  test('canSwap = both legs SWAP_ENABLED and unhalted, gate open or member; REDIRECT no refusal', () => {
    const OPEN = FLAGS_V14.SWAP_ENABLED_BIT;
    const free = { poolHalt: 0, swapGated: false };
    expect(canSwap(OPEN, OPEN, free)).toBe(true);
    expect(canSwap(OPEN, 0, free)).toBe(false);
    expect(canSwap(OPEN | FLAGS_V14.HALT_BIT, OPEN, free)).toBe(false);
    // REDIRECT reroutes to the ColdRef twin (same gates); FLASH_KILL / COOP_KILL leave swap_qe open
    expect(canSwap(OPEN, OPEN, { poolHalt: POOL_HALT_V14.REDIRECT, swapGated: false })).toBe(true);
    expect(
      canSwap(OPEN, OPEN, {
        poolHalt: POOL_HALT_V14.FLASH_KILL | POOL_HALT_V14.COOP_KILL,
        swapGated: false,
      }),
    ).toBe(true);
    expect(canSwap(OPEN, OPEN, { poolHalt: 0, swapGated: true })).toBe(false);
    expect(canSwap(OPEN, OPEN, { poolHalt: 0, swapGated: true }, true)).toBe(true);
  });
});

describe('version -> ABI generation', () => {
  test('each storageVersion picks its own generation, unknown ones throw', () => {
    expect(abiGenerationOf(14)).toBe(ABI_GENERATION);
    expect(ABI_GENERATION).toBe('pool-v14-s14');
    expect(abiGenerationOf(12)).toBe('pool-v2-s12e');
    expect(abiGenerationOf(7)).toBe('pool-v1-s7');
    for (const v of [0, 10, 13, 15]) expect(() => abiGenerationOf(v)).toThrow('no ABI generation');
  });
});

// ── live readers against a mocked pool ───────────────────────────────────────

const POOL = '0xbbbbbbbd7060b1CED79c381eAD40d73FcB9Ae0C6' as Address;
const fnBySel = new Map(
  (POOL_ABI as readonly AbiFunction[])
    .filter((e) => e.type === 'function')
    .map((f) => [`0x${getSelector(getFunctionSignature(f)).replace(/^0x/, '')}`, f]),
);
type Answer = (args: Hex) => unknown[];
/** eth_call by selector -> the named function's outputs, ABI-encoded. */
function pool(answers: Record<string, Answer>, seen: string[] = []): Eip1193Provider {
  return {
    request: async ({ method, params }) => {
      if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
      const { data } = (params as [{ data: Hex }])[0];
      const f = fnBySel.get(data.slice(0, 10));
      if (!f || !answers[f.name]) throw new Error(`unmocked ${f?.name ?? data.slice(0, 10)}`);
      seen.push(f.name);
      return encodeAbiParameters(f.outputs ?? [], answers[f.name](`0x${data.slice(10)}` as Hex));
    },
  };
}
const tokens = Object.values(fixture.legs.tokenOf) as Address[];
const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const idOfArg = (arg: Hex) =>
  tokens.findIndex((t) => t.toLowerCase() === `0x${arg.slice(-40)}`.toLowerCase());

describe('readers', () => {
  const base = {
    storageVersion: () => [14n],
    legEpoch: () => [BigInt(fixture.legs.epoch)],
    getLegs: () => [tokens],
    legIdOf: (a: Hex) => {
      const i = idOfArg(a);
      return [BigInt(Object.keys(fixture.legs.tokenOf)[i] ?? 0), i >= 0];
    },
  };

  test('readLegMap maps ids to tokens at one epoch', async () => {
    const m = await readLegMap(pool(base), POOL);
    expect(m.epoch).toBe(fixture.legs.epoch);
    expect(m.tokenOf.get(4)).toBe(fixture.legs.tokenOf['4'] as Address);
  });

  test('readLegMap refuses a non-v14 pool and a moving epoch', async () => {
    await expect(readLegMap(pool({ ...base, storageVersion: () => [12n] }), POOL)).rejects.toThrow(
      'storageVersion 12',
    );
    let n = 0n;
    await expect(readLegMap(pool({ ...base, legEpoch: () => [n++] }), POOL)).rejects.toThrow(
      'legEpoch moved',
    );
  });

  test('readSwapGates reads both words, the kill bits, the gate and membership', async () => {
    const OPEN = BigInt(FLAGS_V14.SWAP_ENABLED_BIT);
    const p = pool({
      storageVersion: () => [14n],
      getRiskFlags: () => [OPEN],
      poolHalt: () => [0n],
      swapGated: () => [true],
      inSwapGate: () => [true],
      hotGate: () => [[ZERO, ZERO, ZERO, ZERO]],
    });
    const caller = '0x0000000000000000000000000000000000000001' as Address;
    const r = await readSwapGates(p, POOL, tokens[0], tokens[1], { caller });
    expect(r).toMatchObject({ canSwap: true, member: true, swapGated: true, flagsIn: 2 });
    expect((await readSwapGates(p, POOL, tokens[0], tokens[1])).canSwap).toBe(false);
  });

  test('readSwapGates counts a hot-gate-only caller as a member', async () => {
    const caller = '0x00000000000000000000000000000000000000aA' as Address;
    const gates = (hot: Address[]) =>
      pool({
        storageVersion: () => [14n],
        getRiskFlags: () => [BigInt(FLAGS_V14.SWAP_ENABLED_BIT)],
        poolHalt: () => [0n],
        swapGated: () => [true],
        inSwapGate: () => [false],
        hotGate: () => [hot],
      });
    const r = await readSwapGates(gates([ZERO, caller, ZERO, ZERO]), POOL, tokens[0], tokens[1], {
      caller,
    });
    expect(r).toMatchObject({ member: true, canSwap: true });
    const out = await readSwapGates(gates([ZERO, ZERO, ZERO, ZERO]), POOL, tokens[0], tokens[1], {
      caller,
    });
    expect(out).toMatchObject({ member: false, canSwap: false });
  });

  test('readPoolAbi picks the bundled generation by storageVersion', async () => {
    const r = await readPoolAbi(pool({ storageVersion: () => [14n] }), POOL);
    expect(r.generation).toBe('pool-v14-s14');
    expect(String(abiHash(r.abi as unknown[]))).toBe(lock.chains['143'].pins.Pool);
    const old = await readPoolAbi(pool({ storageVersion: () => [12n] }), POOL);
    expect(String(abiHash(old.abi as unknown[]))).toBe(
      lock.chains['143'].previous['pool-v2-s12e'].pins.Pool,
    );
    await expect(readPoolAbi(pool({ storageVersion: () => [13n] }), POOL)).rejects.toThrow(
      'no ABI generation',
    );
  });
});
