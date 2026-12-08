/**
 * Fork check: every exported per-leg reader is ONE bookended, block-pinned read — RUN THIS ON A
 * FORK HOST, NOT HERE.
 *
 * Skips politely unless `FORK_RPC_URL` is set. It never starts a node: point it at an
 * already-running Anvil fork of Monad (143) at a recent block, e.g.
 *   anvil --fork-url <monad rpc> --fork-block-number <recent> --port 8545
 *   FORK_RPC_URL=http://127.0.0.1:8545 bun test test/fork-bookend.test.ts
 *
 * Env:
 *   FORK_RPC_URL  JSON-RPC of the fork (required to run)
 *
 * Read-only against the chain it forked: the one state write is `anvil_setStorageAt` on the LOCAL
 * fork, to prove a pinned read keeps serving the block it pinned while `latest` moves on.
 */
import { describe, expect, test } from 'bun:test';
import type { Address, Eip1193Provider } from '../src/eth/types.js';
import { getAsset } from '../src/pool/index.js';
import { pinBlock } from '../src/pool/lpValue.js';
import {
  assetSlot,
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
} from '../src/pool/storage.js';
import { DEPLOYED_VENUES } from '../src/venues/deployments.generated.js';

const RPC = process.env.FORK_RPC_URL;

/** Core pool on 143 (v14 since the flip). */
const POOL = '0xbbbbbbbd7060b1CED79c381eAD40d73FcB9Ae0C6' as Address;
const STORAGE_VERSION = '0x403ebd03'; // storageVersion()

/** JSON-RPC over `fetch` that records every state read's block tag; no wallet, no signing. */
function recordingProvider(url: string) {
  const log: Array<{ method: string; tag: string; data?: string }> = [];
  const provider = {
    request: async ({ method, params }: { method: string; params?: unknown[] }) => {
      if (method === 'eth_call' || method === 'eth_getStorageAt' || method === 'eth_getCode') {
        const p = params ?? [];
        const data = method === 'eth_call' ? (p[0] as { data?: string }).data : undefined;
        log.push({ method, tag: String(p[p.length - 1]), data });
      }
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params ?? [] }),
      });
      const j = (await r.json()) as { result?: unknown; error?: { message?: string } };
      if (j.error) throw new Error(`${method}: ${j.error.message}`);
      return j.result;
    },
  } as unknown as Eip1193Provider;
  return { provider, log };
}

function coreTokens(): Array<{ symbol: string; address: Address }> {
  const venue = DEPLOYED_VENUES[143]!;
  return ['USDC', 'WETH', 'WMON', 'USDT0', 'AUSD', 'WBTC', 'XAUT0'].map((symbol) => {
    const address = venue.tokens[symbol];
    if (!address) throw new Error(`no token ${symbol} in the 143 venue record`);
    return { symbol, address };
  });
}

const run = RPC ? describe : describe.skip;

run('v14 fork: per-leg readers are bookended and block-pinned', () => {
  test('the fork pool is v14', async () => {
    const { provider } = recordingProvider(RPC!);
    expect(await readPoolLayout(provider, POOL)).toMatchObject({ storageVersion: 14, layout: 14 });
  });

  test('every helper: one pinned (non-latest) block, storageVersion() before AND after', async () => {
    const { provider, log } = recordingProvider(RPC!);
    for (const { symbol, address } of coreTokens()) {
      const leg = await readLegV14(provider, POOL, address);
      const calls: Array<[string, () => Promise<unknown>]> = [
        ['readLegV14', () => readLegV14(provider, POOL, address)],
        ['readMarks', () => readMarks(provider, POOL, address)],
        ['readLegCov', () => readLegCov(provider, POOL, address)],
        ['readCurve', () => readCurve(provider, POOL, leg.curveId)],
        ['readClassHead', () => readClassHead(provider, POOL, address)],
        ['readCustody', () => readCustody(provider, POOL, address)],
        ['readPoolGates', () => readPoolGates(provider, POOL)],
        ['readOracleConfig', () => readOracleConfig(provider, POOL, address)],
        ['readSolvencyState', () => readSolvencyState(provider, POOL)],
      ];
      for (const [name, call] of calls) {
        log.length = 0;
        const out = await call();
        if (name === 'readCurve')
          expect(`${symbol} curve ${leg.curveId}: ${out !== null}`).toBe(
            `${symbol} curve ${leg.curveId}: true`,
          );
        const tags = [...new Set(log.map((l) => l.tag))];
        expect(`${symbol}.${name} tags=${tags.join(',')}`).toMatch(
          new RegExp(`^${symbol}\\.${name} tags=0x[0-9a-f]+$`),
        );
        const bookends = log.filter((l) => l.method === 'eth_call' && l.data === STORAGE_VERSION);
        expect(`${symbol}.${name} bookends=${bookends.length}`).toBe(
          `${symbol}.${name} bookends=2`,
        );
      }
    }
  }, 120_000);

  test('storage reader = ABI getAsset at the same block, for every core leg', async () => {
    const { provider } = recordingProvider(RPC!);
    const head = Number(await provider.request({ method: 'eth_blockNumber', params: [] } as never));
    const at = pinBlock(provider, head);
    for (const { symbol, address } of coreTokens()) {
      const [leg, abi] = await Promise.all([
        readLegV14(at, POOL, address),
        getAsset(at, POOL, address),
      ]);
      for (const f of ['reserves', 'liabilities', 'liquidityIndexWad', 'curveId', 'flags'] as const)
        expect(`${symbol}.${f}=${leg[f]}`).toBe(`${symbol}.${f}=${abi[f]}`);
    }
  }, 120_000);

  test('a pinned read keeps its block while latest moves on (local fork write only)', async () => {
    const { provider } = recordingProvider(RPC!);
    const { address } = coreTokens()[0]!;
    const pinned = Number(
      await provider.request({ method: 'eth_blockNumber', params: [] } as never),
    );
    const before = await readLegV14(provider, POOL, address);
    // Seal `pinned` first: Anvil applies `anvil_setStorageAt` to the head block's live state.
    await provider.request({ method: 'evm_mine', params: [] } as never);
    // Rewrite the leg's BOOK word (reserves | liabilities << 128) on the LOCAL fork and mine.
    const book = await assetSlot(provider, POOL, address);
    const bumped = (before.reserves + 1n) | (before.liabilities << 128n);
    await provider.request({
      method: 'anvil_setStorageAt',
      params: [POOL, `0x${book.toString(16)}`, `0x${bumped.toString(16).padStart(64, '0')}`],
    } as never);
    await provider.request({ method: 'evm_mine', params: [] } as never);

    const old = await readLegV14(pinBlock(provider, pinned), POOL, address);
    const now = await readLegV14(provider, POOL, address);
    expect(old.reserves).toBe(before.reserves);
    expect(now.reserves).toBe(before.reserves + 1n);
    expect(now.liabilities).toBe(before.liabilities);
  }, 120_000);
});
