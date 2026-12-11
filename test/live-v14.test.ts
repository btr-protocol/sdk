/** Live read of the Monad core pool (storageVersion 14), through BTR's read relay (`/v1/rpc`).
 *
 *  Opt-in: runs only with `BTR_LIVE_TESTS=1` (test.yml sets it for CI). A plain `bun test` skips
 *  it, so an offline checkout is never red on the network. It proves version auto-detection
 *  against the chain (`storageVersion()` + slot-5 layout tag + slot-127 impl copy) and that the
 *  core legs decode to sane values. It does not price a swap: the SDK has no TS pricer.
 */
import { describe, expect, test } from 'bun:test';
import lock from '../abis.lock.json' with { type: 'json' };
import { ADMIN_ABI } from '../src/abis/Admin';
import { POOL_ABI } from '../src/abis/Pool';
import { abiHash } from '../src/abis/hash';
import { type Abi, type AbiFunction, getFunctionSignature, getSelector } from '../src/eth/abi';
import { relayProvider } from '../src/eth/reader';
import type { Address, Hex } from '../src/eth/types';
import {
  SWAP14_TOPIC,
  decodeSwap14,
  getAsset,
  readLegMap,
  readPoolAbi,
  readStorageVersion,
  readSwapGates,
} from '../src/pool/index';
import { readPoolLayout } from '../src/pool/storage';
import { DEPLOYED_VENUES } from '../src/venues/deployments.generated';
import fixture from './fixtures/swap14-monad.json' with { type: 'json' };

const LIVE = process.env.BTR_LIVE_TESTS === '1';
const MONAD = 143;
const POOL = '0xbbbbbbbd7060b1CED79c381eAD40d73FcB9Ae0C6' as Address;
// `callGas`: the relay refuses anonymous eth_call without a gas field.
const CALL_GAS = '0x989680';
// Live reads cross the relay (about 1-2 s per round trip): bun's 5 s default is too tight.
const LIVE_TIMEOUT_MS = 60_000;

const d = LIVE ? describe : describe.skip;

// The 143 venue names the core pool (its `btr-core` pools entry). Offline: a stale generated file fails here.
test('the 143 venue record names the core pool', () => {
  const core = DEPLOYED_VENUES[MONAD]?.pools.find((p) => p.tag === 'btr-core');
  expect(core?.address.toLowerCase()).toBe(POOL.toLowerCase());
});

d('live Monad core pool (v14)', () => {
  const provider = relayProvider(MONAD, { callGas: CALL_GAS });
  const tokens = DEPLOYED_VENUES[MONAD]!.tokens;

  test(
    'detects storageVersion 14 with layout tag 14 and impl copy',
    async () => {
      const info = await readPoolLayout(provider, POOL);
      expect(info.storageVersion).toBe(14);
      expect(info.layout).toBe(14);
      expect(info.layoutTag).toBe(14);
      expect([0, 1]).toContain(info.profile);
    },
    LIVE_TIMEOUT_MS,
  );

  test(
    'core legs decode to sane values',
    async () => {
      const decimals: Record<string, number> = { USDC: 6, WETH: 18, WMON: 18 };
      for (const [sym, want] of Object.entries(decimals)) {
        const token = tokens[sym] as Address | undefined;
        expect(token, `${sym} in the 143 venue record`).toBeDefined();
        const a = await getAsset(provider, POOL, token!);
        expect(a.decimals, `${sym} decimals`).toBe(want);
        expect(a.curveId, `${sym} curveId (0 = no curve)`).toBeGreaterThan(0);
        expect(a.minFeePbps, `${sym} minFeePbps`).toBeLessThan(10_000);
      }
    },
    LIVE_TIMEOUT_MS,
  );

  // ── the v14 ABI against the live code ──
  const EIP1967 = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
  const ADMIN = '0xbbbbbbb11d97d894264e1928144c2433D8734cea' as Address;
  const rpc = <T>(method: string, params: unknown[]) =>
    provider.request({ method, params }) as Promise<T>;
  const word = (fn: string, to: Address = POOL) =>
    rpc<Hex>('eth_call', [{ to, data: getSelector(`${fn}()`) }, 'latest']).then(
      (w) => `0x${w.slice(-40)}` as Address,
    );
  const code = async (a: Address) =>
    (await rpc<string>('eth_getCode', [a, 'latest'])).toLowerCase();
  const implOf = async (proxy: Address) =>
    `0x${(await rpc<string>('eth_getStorageAt', [proxy, EIP1967, 'latest'])).slice(-40)}` as Address;
  const push4 = (f: AbiFunction) => `63${getSelector(getFunctionSignature(f)).replace(/^0x/, '')}`;
  const fns = (abi: Abi) => abi.filter((e) => e.type === 'function') as AbiFunction[];

  test(
    'storageVersion 14 selects the pinned v14 Pool ABI',
    async () => {
      expect(await readStorageVersion(provider, POOL)).toBe(14);
      const r = await readPoolAbi(provider, POOL);
      expect(r.generation).toBe('pool-v14-s14');
      expect(String(abiHash(r.abi as unknown[]))).toBe(lock.chains['143'].pins.Pool);
      expect((await implOf(POOL)).toLowerCase()).toBe(lock.chains['143'].source.pool_impl);
    },
    LIVE_TIMEOUT_MS,
  );

  test(
    'every POOL_ABI function is answered by the live pool (hot impl, cold dispatcher, facets)',
    async () => {
      const hot = await code(await implOf(POOL));
      const cold = await code(await word('COLD'));
      const admin = await code(await word('COLD_ADMIN'));
      // PoolHot answers its own selectors; PoolCold its getters and, through its routing table,
      // every facet selector (a facet's own code alone is not enough: LP_ADMIN() lives in ColdLP
      // but no table routes it); ColdAdmin takes whatever no table claims.
      const missing = fns(POOL_ABI).filter((f) => {
        const s = push4(f);
        return !(hot.includes(s) || cold.includes(s) || admin.includes(s));
      });
      expect(missing.map(getFunctionSignature)).toEqual([]);
    },
    LIVE_TIMEOUT_MS,
  );

  test(
    'every ADMIN_ABI function is in the live Admin impl',
    async () => {
      const admin = await code(await implOf(ADMIN));
      expect((await implOf(ADMIN)).toLowerCase()).toBe(lock.chains['143'].source.admin_impl);
      expect(
        fns(ADMIN_ABI)
          .filter((f) => !admin.includes(push4(f)))
          .map(getFunctionSignature),
      ).toEqual([]);
    },
    LIVE_TIMEOUT_MS,
  );

  test(
    'the committed Swap14 fixture is the chain log, and its legs are the chain leg map',
    async () => {
      const b = fixture.log.blockNumber;
      const logs = await rpc<{ topics: Hex[]; data: Hex; transactionHash: string }[]>(
        'eth_getLogs',
        [{ address: POOL, topics: [SWAP14_TOPIC], fromBlock: b, toBlock: b }],
      );
      const hit = logs.find((l) => l.transactionHash === fixture.log.transactionHash);
      expect(hit?.data).toBe(fixture.log.data as Hex);
      expect(decodeSwap14(hit!)).toEqual(decodeSwap14(fixture.log as { topics: Hex[]; data: Hex }));
      const legs = await readLegMap(provider, POOL, BigInt(b));
      expect(legs.epoch).toBe(fixture.legs.epoch);
      expect(Object.fromEntries([...legs.tokenOf].map(([k, v]) => [String(k), v]))).toEqual(
        fixture.legs.tokenOf,
      );
    },
    LIVE_TIMEOUT_MS,
  );

  test(
    'swap gates read on the live pool',
    async () => {
      const r = await readSwapGates(provider, POOL, tokens.USDC as Address, tokens.WETH as Address);
      expect(typeof r.canSwap).toBe('boolean');
      expect(r.poolHalt).toBeGreaterThanOrEqual(0);
    },
    LIVE_TIMEOUT_MS,
  );
});
