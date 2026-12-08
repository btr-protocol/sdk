/** Live read of the Monad core pool (storageVersion 14), through BTR's read relay (`/v1/rpc`).
 *
 *  Opt-in: runs only with `BTR_LIVE_TESTS=1` (test.yml sets it for CI). A plain `bun test` skips
 *  it, so an offline checkout is never red on the network. It proves version auto-detection
 *  against the chain (`storageVersion()` + slot-5 layout tag + slot-127 impl copy) and that the
 *  core legs decode to sane values. It does not price a swap: the SDK has no TS pricer.
 */
import { describe, expect, test } from 'bun:test';
import { relayProvider } from '../src/eth/reader';
import type { Address } from '../src/eth/types';
import { getAsset } from '../src/pool/index';
import { readPoolLayout } from '../src/pool/storage';
import { DEPLOYED_VENUES } from '../src/venues/deployments.generated';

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
});
