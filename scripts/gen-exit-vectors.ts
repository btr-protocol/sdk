// Same-asset exit vectors: v14 `previewWithdraw` (ColdLPLib.exitMu) on the live Monad core pool at
// one pinned block, read-only eth_call over a public RPC at <= 1 request/s. Writes
// test/fixtures/exit-rate-143.json; test/exit-rate-vectors.test.ts replays it through `exitMuTerm`.
// Usage: EXIT_VECTORS_RPC=<url> bun scripts/gen-exit-vectors.ts
import { writeFileSync } from 'node:fs';
import { POOL_ABI } from '../src/abis/Pool.js';
import { decodeFn, encodeFn } from '../src/eth/abi.js';
import type { Address, Hex } from '../src/eth/types.js';
import { toAsset } from '../src/pool/asset.js';
import { DEPLOYED_VENUES } from '../src/venues/deployments.generated.js';

const RPC = process.env.EXIT_VECTORS_RPC ?? 'https://rpc.monad.xyz';
const POOL = '0xbbbbbbbd7060b1CED79c381eAD40d73FcB9Ae0C6' as Address;
const LEGS = ['USDC', 'AUSD', 'USDT0', 'WETH', 'WMON'];
/** LP shares burned per vector, in whole units of the leg (scaled by its decimals). */
const LP_UNITS: Record<string, bigint> = { WETH: 1n, WMON: 10_000n };

let last = 0;
async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const wait = last + 1_100 - Date.now();
  if (wait > 0) await Bun.sleep(wait);
  last = Date.now();
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message?: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

// biome-ignore lint/suspicious/noExplicitAny: ABI-generic call helper
async function call(fn: string, args: unknown[], block: Hex): Promise<any> {
  // biome-ignore lint/suspicious/noExplicitAny: ABI-generic call helper
  const data = encodeFn({ abi: POOL_ABI, functionName: fn as any, args: args as any });
  const out = (await rpc('eth_call', [{ to: POOL, data }, block])) as Hex;
  // biome-ignore lint/suspicious/noExplicitAny: ABI-generic call helper
  return decodeFn({ abi: POOL_ABI, functionName: fn as any, data: out });
}

const tokens = DEPLOYED_VENUES[143]!.tokens as Record<string, Address>;
const block = (await rpc('eth_blockNumber', [])) as Hex;
const [cWad, ok, tollWad] = (await call('poolSolvencyWad', [], block)) as [bigint, boolean, bigint];
const vectors = [];
for (const sym of LEGS) {
  const tk = tokens[sym]!;
  const a = toAsset(await call('getAsset', [tk], block));
  const [, priced] = (await call('getLegMark', [tk], block)) as [bigint, boolean, bigint];
  const [, invested] = (await call('getBuffer', [tk], block)) as [bigint, bigint, bigint];
  const lp = (LP_UNITS[sym] ?? 1_000n) * 10n ** BigInt(a.decimals);
  const [amountOut, haircut] = (await call('previewWithdraw', [tk, lp], block)) as [bigint, bigint];
  vectors.push({
    symbol: sym,
    decimals: a.decimals,
    reserves: a.reserves.toString(),
    liabilities: a.liabilities.toString(),
    indexWad: a.liquidityIndexWad.toString(),
    priced,
    invested: invested.toString(),
    lp: lp.toString(),
    amountOut: amountOut.toString(),
    haircut: haircut.toString(),
  });
}
const out = {
  _doc: 'v14 previewWithdraw on the Monad core pool (read-only eth_call); scripts/gen-exit-vectors.ts',
  chainId: 143,
  pool: POOL,
  block: Number(BigInt(block)),
  cWad: cWad.toString(),
  ok,
  tollWad: tollWad.toString(),
  vectors,
};
const path = new URL('../test/fixtures/exit-rate-143.json', import.meta.url).pathname;
writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`);
console.log(`wrote ${path} @ block ${out.block}`);
