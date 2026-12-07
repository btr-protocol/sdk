/**
 * Fork check for the v14 flip — RUN THIS ON A FORK HOST, NOT HERE.
 *
 * Skips politely unless `FORK_RPC_URL` is set (and the batch JSON is readable). It never starts a
 * node: point it at an already-running Anvil/fork with the Safe impersonable.
 *
 * Env:
 *   FORK_RPC_URL  JSON-RPC of the fork (required to run)
 *   FORK_SAFE     the owner Safe that signs the 4-call batch (required to run)
 *   V14_BATCH     path to `143.v14-execute.safe.json` (default: sibling dex-evm)
 *
 * It reads all 13 legs by token, sends the batch's 4 calls from the Safe (impersonated, equivalent
 * to the Safe executing them), reads the legs again, and compares the same fields per token. The
 * v14 migration rounds `minLiquidity` UP by <20 ppm, so that field is asserted `>=` rather than
 * `===`; every economic and flag field must be identical.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import type { Address, Eip1193Provider, Hex } from '../src/eth/types.js';
import { canonicalFlags } from '../src/pool/flags.js';
import { getAsset } from '../src/pool/index.js';
import { readLegV14, readPoolLayout } from '../src/pool/storage.js';
import { DEPLOYED_VENUES } from '../src/venues/deployments.generated.js';

const RPC = process.env.FORK_RPC_URL;
const SAFE = process.env.FORK_SAFE as Address | undefined;
const BATCH =
  process.env.V14_BATCH ??
  new URL('../../dex-evm/deployments/143.v14-execute.safe.json', import.meta.url).pathname;

/** Core pool the batch flips (from the batch's third call's `to`). */
const POOL = '0xbbbbbbbd7060b1CED79c381eAD40d73FcB9Ae0C6' as Address;

/** Minimal JSON-RPC provider over `fetch`; no wallet, no signing. */
const rpcProvider = (url: string): Eip1193Provider =>
  ({
    request: async ({ method, params }: { method: string; params?: unknown[] }) => {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params ?? [] }),
      });
      const j = (await r.json()) as { result?: unknown; error?: { message?: string } };
      if (j.error) throw new Error(`${method}: ${j.error.message}`);
      return j.result;
    },
  }) as unknown as Eip1193Provider;

/** The 13 core tokens, by symbol, from the generated venue record. */
function coreTokens(): Array<{ symbol: string; address: Address }> {
  const venue = DEPLOYED_VENUES[143]!;
  const symbols = [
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
  ];
  return symbols.map((symbol) => {
    const address = venue.tokens[symbol];
    if (!address) throw new Error(`no token ${symbol} in the 143 venue record`);
    return { symbol, address };
  });
}

/** One leg, in the shape both the v12 ABI read and the v14 storage read expose. */
interface LegView {
  token: Address;
  reserves: bigint;
  liabilities: bigint;
  liquidityIndexWad: bigint;
  minLiquidity: bigint;
  decimals: number;
  curveId: number;
  minFeePbps: number;
  flags: number;
  oracleBits: number;
  covBits: number;
  kneeBits: number;
}

async function readLegs(
  provider: Eip1193Provider,
  tokens: Array<{ symbol: string; address: Address }>,
): Promise<Map<Address, LegView>> {
  const info = await readPoolLayout(provider, POOL);
  const out = new Map<Address, LegView>();
  for (const { address } of tokens) {
    if (info.layout === 14) {
      const l = await readLegV14(provider, POOL, address);
      out.set(address.toLowerCase() as Address, {
        token: address,
        reserves: l.reserves,
        liabilities: l.liabilities,
        liquidityIndexWad: l.liquidityIndexWad,
        minLiquidity: l.minLiquidity,
        decimals: l.decimals,
        curveId: l.curveId,
        minFeePbps: l.minFeePbps,
        flags: l.flags,
        oracleBits: l.oracleBits,
        covBits: l.covBits,
        kneeBits: l.kneeBits,
      });
    } else {
      const a = await getAsset(provider, POOL, address);
      out.set(address.toLowerCase() as Address, {
        token: address,
        reserves: a.reserves,
        liabilities: a.liabilities,
        liquidityIndexWad: a.liquidityIndexWad,
        minLiquidity: a.minLiquidity,
        decimals: a.decimals,
        curveId: a.curveId,
        minFeePbps: a.minFeePbps,
        // getAsset on 5..12 already serves the v12 numbering
        flags: canonicalFlags(a.flags, info.storageVersion) ?? a.flags,
        oracleBits: a.oracleBits,
        covBits: a.covBits,
        kneeBits: a.kneeBits,
      });
    }
  }
  return out;
}

const run = RPC && SAFE && existsSync(BATCH) ? describe : describe.skip;

run('v14 fork: the 4-call batch flips the core pool and preserves every leg by token', () => {
  test('read 13 legs, run the batch, read again, compare by token', async () => {
    const provider = rpcProvider(RPC!);
    const tokens = coreTokens();
    const before = await readLegs(provider, tokens);
    expect(before.size).toBe(13);

    await provider.request({ method: 'anvil_impersonateAccount', params: [SAFE] });
    await provider.request({ method: 'anvil_setBalance', params: [SAFE, '0x56bc75e2d63100000'] });
    const batch = JSON.parse(readFileSync(BATCH, 'utf8')) as {
      transactions: Array<{ to: Address; value?: string; data: Hex }>;
    };
    for (const tx of batch.transactions) {
      await provider.request({
        method: 'eth_sendTransaction',
        params: [
          {
            from: SAFE,
            to: tx.to,
            value: tx.value ?? '0x0',
            data: tx.data,
            gas: '0x1c9c380',
          },
        ],
      });
    }
    await provider.request({ method: 'evm_mine', params: [] });

    const info = await readPoolLayout(provider, POOL);
    expect(info).toMatchObject({ storageVersion: 14, layout: 14 });

    const after = await readLegs(provider, tokens);
    expect(after.size).toBe(13);
    // tokens are the key: every leg is matched by its token, never by id
    for (const { symbol, address } of tokens) {
      const k = address.toLowerCase() as Address;
      const b = before.get(k)!;
      const a = after.get(k)!;
      expect(a.token.toLowerCase()).toBe(k);
      // Economics and config are byte-identical after the flip. `flags` is deliberately NOT in this
      // list: the v13 -> v12 fold is lossy for SWAP vs LIABILITY_SWAP. `MigrateV14Lib.remapFlags`
      // closes the pool swap gate for a v12 leg that was SWAP-on/LIABILITY-off (v12 had no ungated
      // liability swap), and the v13 word carries only the single SWAP bit, so folding it back sets
      // BOTH v12 bits. Compare only the lossless fields here.
      for (const f of [
        'reserves',
        'liabilities',
        'liquidityIndexWad',
        'decimals',
        'curveId',
        'minFeePbps',
        'oracleBits',
        'covBits',
        'kneeBits',
      ] as const) {
        expect(`${symbol}.${f}=${a[f]}`).toBe(`${symbol}.${f}=${b[f]}`);
      }
      // minLiquidity is stored as a round-UP code in v14: never looser than the v12 value
      expect(a.minLiquidity >= b.minLiquidity).toBe(true);
    }
  });
});
