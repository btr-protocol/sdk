/**
 * Fork check: native MON in and out on the direct single-leg path (`buildSwapCalls` → one
 * `swap_qe` with `SC.NATIVE`, `value = amountIn`). RUN ON A FORK, never against a live chain.
 *
 * Skips unless `FORK_RPC_URL` points at an Anvil fork of Monad (143), e.g.
 *   anvil --fork-url https://rpc2.monad.xyz --port 8546
 *   FORK_RPC_URL=http://127.0.0.1:8546 bun test test/fork-native.test.ts
 *
 * Fork-only state edits (anvil cheatcodes, nothing is broadcast): a fresh funded account, and the
 * core pool's WMON leg un-halted by impersonating the pool's `admin` (the live leg is halted).
 *
 * Asserts, both directions: the user ends with 0 WMON (no wrapped residue), the output equals the
 * `eth_call` of the same swap (exact out), and native moves by exactly amountIn / out plus gas.
 */
import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { type Abi, decodeFn, encodeFn } from '../src/eth/abi.js';
import type { Address, Hex } from '../src/eth/types.js';
import { buildSwapCalls } from '../src/router/index.js';
import { DEPLOYED_VENUES } from '../src/venues/deployments.generated.js';

const RPC = process.env.FORK_RPC_URL;
const POOL = '0xbbbbbbbd7060b1CED79c381eAD40d73FcB9Ae0C6' as Address;
const USER = '0x00000000000000000000000000000000000B7c01' as Address;
const HALT_BIT = 1; // FLAGS_V14.HALT_BIT

const ABI: Abi = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'a', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'admin',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    type: 'function',
    name: 'adminUnhaltAsset',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'token', type: 'address' },
      { name: 'src', type: 'uint16' },
    ],
    outputs: [],
  },
];

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const r = await fetch(RPC as string, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: T; error?: { message?: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

const hex = (v: bigint) => `0x${v.toString(16)}`;
const call = (to: Address, data: Hex, from: Address = USER, value = 0n) =>
  rpc<Hex>('eth_call', [{ from, to, data, value: hex(value) }, 'latest']);
/** Quote `c` as the NEXT block will execute it: pin that block's timestamp, then `eth_call` it
 *  with the same block overrides (pricing is time-dependent, so a `latest` quote can drift). */
async function quoteNext(c: { to: Address; data: Hex; value: bigint }): Promise<bigint> {
  const b = await rpc<{ number: Hex; timestamp: Hex }>('eth_getBlockByNumber', ['latest', false]);
  const time = BigInt(b.timestamp) + 1n;
  await rpc('evm_setNextBlockTimestamp', [hex(time)]);
  const tx = { from: USER, to: c.to, data: c.data, value: hex(c.value) };
  const over = { number: hex(BigInt(b.number) + 1n), time: hex(time) };
  return BigInt(await rpc<Hex>('eth_call', [tx, 'latest', {}, over]));
}
const erc20Bal = async (token: Address, who: Address) =>
  BigInt(await call(token, encodeFn({ abi: ABI, functionName: 'balanceOf', args: [who] })));
const nativeBal = async (who: Address) => BigInt(await rpc<Hex>('eth_getBalance', [who, 'latest']));

/** Send from an impersonated account; returns the wei it paid in gas (limit × price). Throws on a revert. */
async function send(from: Address, c: { to: Address; data: Hex; value: bigint }): Promise<bigint> {
  const tx = await rpc<Hex>('eth_sendTransaction', [
    { from, to: c.to, data: c.data, value: hex(c.value), gas: hex(3_000_000n) },
  ]);
  type Receipt = { status: Hex; effectiveGasPrice: Hex } | null;
  let r: Receipt = null;
  // Anvil returns the hash before a forked block is mined: poll for the receipt.
  for (let i = 0; !r && i < 100; i++) {
    r = await rpc<Receipt>('eth_getTransactionReceipt', [tx]);
    if (!r) await Bun.sleep(100);
  }
  if (!r) throw new Error(`no receipt: ${tx}`);
  if (BigInt(r.status) !== 1n) throw new Error(`reverted: ${c.to} ${c.data.slice(0, 10)}`);
  // Monad (and Anvil on chain 143) charges the gas LIMIT, not gasUsed.
  const { gas } = await rpc<{ gas: Hex }>('eth_getTransactionByHash', [tx]);
  return BigInt(gas) * BigInt(r.effectiveGasPrice);
}

setDefaultTimeout(60_000);

describe.skipIf(!RPC)('direct path: native MON in and out on a Monad fork', () => {
  const tokens = DEPLOYED_VENUES[143]!.tokens;
  const WMON = tokens.WMON as Address;
  const USDC = tokens.USDC as Address;
  const opts = { recipient: USER, sender: USER, wrappedNative: WMON };

  test('setup: fund the user, un-halt the WMON leg on the fork', async () => {
    expect(BigInt(await rpc<Hex>('eth_chainId'))).toBe(143n);
    await rpc('anvil_setBalance', [USER, hex(100n * 10n ** 18n)]);
    await rpc('anvil_impersonateAccount', [USER]);
    const admin = decodeFn<Address>({
      abi: ABI,
      functionName: 'admin',
      data: await call(POOL, encodeFn({ abi: ABI, functionName: 'admin' })),
    });
    await rpc('anvil_setBalance', [admin, hex(10n ** 18n)]);
    await rpc('anvil_impersonateAccount', [admin]);
    const data = encodeFn({ abi: ABI, functionName: 'adminUnhaltAsset', args: [WMON, HALT_BIT] });
    await send(admin, { to: POOL, data, value: 0n });
    await rpc('anvil_stopImpersonatingAccount', [admin]);
  });

  test('MON in → USDC: one valued swap, exact out, no WMON residue', async () => {
    const amountIn = 10n ** 18n;
    const legs = [
      {
        pool: POOL,
        tokenIn: WMON,
        tokenOut: USDC,
        amountIn,
        minOut: 1n,
        quotedOut: 1n,
        wrapIn: true,
      },
    ];
    const calls = buildSwapCalls(legs, opts);
    expect(calls).toHaveLength(1);
    expect(calls[0].value).toBe(amountIn);
    const want = await quoteNext(calls[0]);
    expect(want).toBeGreaterThan(0n);
    const [mon0, usdc0, wmon0] = await Promise.all([
      nativeBal(USER),
      erc20Bal(USDC, USER),
      erc20Bal(WMON, USER),
    ]);
    const gas = await send(USER, calls[0]);
    expect(await erc20Bal(USDC, USER)).toBe(usdc0 + want);
    expect(await nativeBal(USER)).toBe(mon0 - amountIn - gas);
    expect(await erc20Bal(WMON, USER)).toBe(wmon0);
    expect(wmon0).toBe(0n);
  });

  test('USDC → MON out: approve + swap, exact out paid in native, no WMON residue', async () => {
    const amountIn = (await erc20Bal(USDC, USER)) / 2n;
    expect(amountIn).toBeGreaterThan(0n);
    const legs = [
      {
        pool: POOL,
        tokenIn: USDC,
        tokenOut: WMON,
        amountIn,
        minOut: 1n,
        quotedOut: 1n,
        unwrapOut: true,
      },
    ];
    const calls = buildSwapCalls(legs, opts);
    expect(calls).toHaveLength(2); // approve, swap
    expect(calls.every((c) => c.value === 0n)).toBe(true);
    const mon0 = await nativeBal(USER);
    let gas = await send(USER, calls[0]);
    const want = await quoteNext(calls[1]);
    expect(want).toBeGreaterThan(0n);
    gas += await send(USER, calls[1]);
    expect(await nativeBal(USER)).toBe(mon0 + want - gas);
    expect(await erc20Bal(WMON, USER)).toBe(0n);
  });
});
