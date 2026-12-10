import { describe, expect, test } from 'bun:test';
import { type ExecLeg, buildSwapCalls, totalValue } from './index.js';

const USER = '0x00000000000000000000000000000000000000AA' as const;
const USDC = '0x0000000000000000000000000000000000000001' as const;
const USDT = '0x0000000000000000000000000000000000000002' as const;
const WNATIVE = '0x0000000000000000000000000000000000000003' as const;
const POOL_S = '0x0000000000000000000000000000000000000010' as const;
const POOL_V = '0x0000000000000000000000000000000000000020' as const;

const SWAP_SEL = '0x01dc30b8'; // swap_qe(address,address,uint256,uint256,address,uint256)
const APPROVE_SEL = '0x095ea7b3'; // approve(address,uint256)
const DEPOSIT_SEL = '0xd0e30db0'; // deposit()
const WITHDRAW_SEL = '0x2e1a7d4d'; // withdraw(uint256)
const MAX_UINT256 = (1n << 256n) - 1n;
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

/** swap_qe(tokenIn, tokenOut, amountIn, minOut, recipient, deadline) calldata → its words. */
const swapArgs = (data: string) => {
  const w = (i: number) => data.slice(10 + 64 * i, 10 + 64 * (i + 1));
  return {
    tokenIn: `0x${w(0).slice(24)}`,
    tokenOut: `0x${w(1).slice(24)}`,
    minOut: BigInt(`0x${w(3)}`),
  };
};

// The call builders never read `quotedOut` (display and the fallback floor only), so these
// fixtures pin it AT the `minOut` each test is actually asserting on, i.e. a leg quoted with zero
// slippage. It is required on the type because every real producer knows it.

/** Last word of approve(spender, amount) calldata → amount. */
const approveAmount = (data: string): bigint => BigInt(`0x${data.slice(2 + 8 + 64)}`);

describe('buildSwapCalls', () => {
  test('single direct leg → [approve exact, swap]', () => {
    const legs: ExecLeg[] = [
      {
        pool: POOL_S,
        tokenIn: USDC,
        tokenOut: USDT,
        amountIn: 1000n,
        quotedOut: 995n,
        minOut: 995n,
      },
    ];
    const calls = buildSwapCalls(legs, { recipient: USER });
    expect(calls.length).toBe(2);
    expect(calls[0].to.toLowerCase()).toBe(USDC.toLowerCase()); // approve on the token
    expect(calls[0].data.startsWith(APPROVE_SEL)).toBe(true);
    expect(approveAmount(calls[0].data)).toBe(1000n); // exact amount, not max
    expect(calls[1].to.toLowerCase()).toBe(POOL_S.toLowerCase()); // swap on the pool
    expect(calls[1].data.startsWith(SWAP_SEL)).toBe(true);
    expect(totalValue(calls)).toBe(0n);
  });

  test('approveMax=true → max uint256 allowance', () => {
    const legs: ExecLeg[] = [
      {
        pool: POOL_S,
        tokenIn: USDC,
        tokenOut: USDT,
        amountIn: 1000n,
        quotedOut: 995n,
        minOut: 995n,
      },
    ];
    const calls = buildSwapCalls(legs, { recipient: USER, approveMax: true });
    expect(approveAmount(calls[0].data)).toBe(MAX_UINT256);
  });

  test('split across two pools (same tokenIn) → 2 approvals (distinct spenders) + 2 swaps, approvals first', () => {
    const legs: ExecLeg[] = [
      {
        pool: POOL_S,
        tokenIn: USDC,
        tokenOut: USDT,
        amountIn: 700n,
        quotedOut: 696n,
        minOut: 696n,
      },
      {
        pool: POOL_V,
        tokenIn: USDC,
        tokenOut: USDT,
        amountIn: 300n,
        quotedOut: 298n,
        minOut: 298n,
      },
    ];
    const calls = buildSwapCalls(legs, { recipient: USER });
    expect(calls.length).toBe(4);
    expect(calls.slice(0, 2).every((c) => c.data.startsWith(APPROVE_SEL))).toBe(true);
    expect(calls.slice(2).every((c) => c.data.startsWith(SWAP_SEL))).toBe(true);
    expect(new Set(calls.slice(0, 2).map((c) => c.to.toLowerCase())).size).toBe(1); // same token
    expect(
      calls
        .slice(0, 2)
        .map((c) => approveAmount(c.data))
        .sort(),
    ).toEqual([300n, 700n]);
  });

  test('needsApproval=false skips approvals (cached allowance)', () => {
    const legs: ExecLeg[] = [
      {
        pool: POOL_S,
        tokenIn: USDC,
        tokenOut: USDT,
        amountIn: 1000n,
        quotedOut: 995n,
        minOut: 995n,
      },
    ];
    const calls = buildSwapCalls(legs, { recipient: USER, needsApproval: () => false });
    expect(calls.length).toBe(1);
    expect(calls[0].data.startsWith(SWAP_SEL)).toBe(true);
  });

  test('wrapIn leg → one swap of SC.NATIVE carrying value = amountIn, no wrap, no approve', () => {
    const legs: ExecLeg[] = [
      {
        pool: POOL_V,
        tokenIn: WNATIVE,
        tokenOut: USDT,
        amountIn: 5n,
        quotedOut: 4n,
        minOut: 4n,
        wrapIn: true,
      },
    ];
    const calls = buildSwapCalls(legs, { recipient: USER, wrappedNative: WNATIVE });
    expect(calls).toHaveLength(1);
    expect(calls[0].to).toBe(POOL_V);
    expect(calls[0].data.startsWith(SWAP_SEL)).toBe(true);
    expect(swapArgs(calls[0].data).tokenIn).toBe(NATIVE);
    expect(swapArgs(calls[0].data).tokenOut).toBe(USDT.toLowerCase());
    expect(calls[0].value).toBe(5n);
    expect(totalValue(calls)).toBe(5n);
    // The allowance probe is never asked about a native input.
    const probed: string[] = [];
    buildSwapCalls(legs, {
      recipient: USER,
      wrappedNative: WNATIVE,
      needsApproval: (t) => {
        probed.push(t);
        return true;
      },
    });
    expect(probed).toEqual([]);
  });

  test('unwrapOut legs → swaps ask for SC.NATIVE, no trailing withdraw, no sender needed', () => {
    const legs: ExecLeg[] = [
      {
        pool: POOL_V,
        tokenIn: USDC,
        tokenOut: WNATIVE,
        amountIn: 9n,
        quotedOut: 4n,
        minOut: 4n,
        unwrapOut: true,
      },
      {
        pool: POOL_S,
        tokenIn: USDC,
        tokenOut: WNATIVE,
        amountIn: 9n,
        quotedOut: 3n,
        minOut: 3n,
        unwrapOut: true,
      },
    ];
    const calls = buildSwapCalls(legs, { recipient: USER, wrappedNative: WNATIVE });
    expect(calls.filter((c) => c.data.startsWith(WITHDRAW_SEL) || c.data === DEPOSIT_SEL)).toEqual(
      [],
    );
    const swaps = calls.filter((c) => c.data.startsWith(SWAP_SEL));
    expect(swaps.map((c) => swapArgs(c.data).tokenOut)).toEqual([NATIVE, NATIVE]);
    expect(swaps.map((c) => swapArgs(c.data).minOut)).toEqual([4n, 3n]);
    expect(totalValue(calls)).toBe(0n);
  });

  test('wrap/unwrap flag that does not match the chain wrapped native is refused', () => {
    const wrong: ExecLeg[] = [
      {
        pool: POOL_V,
        tokenIn: USDC,
        tokenOut: USDT,
        amountIn: 5n,
        quotedOut: 4n,
        minOut: 4n,
        wrapIn: true,
      },
    ];
    expect(() => buildSwapCalls(wrong, { recipient: USER, wrappedNative: WNATIVE })).toThrow();
    // Missing wrappedNative is equally refused: it would encode a call to `undefined`.
    const right: ExecLeg[] = [
      {
        pool: POOL_V,
        tokenIn: WNATIVE,
        tokenOut: USDT,
        amountIn: 5n,
        quotedOut: 4n,
        minOut: 4n,
        wrapIn: true,
      },
    ];
    expect(() => buildSwapCalls(right, { recipient: USER })).toThrow();
  });

  test('dedup approvals for the same (token,pool) across legs — exact Σ amountIn', () => {
    const legs: ExecLeg[] = [
      {
        pool: POOL_S,
        tokenIn: USDC,
        tokenOut: USDT,
        amountIn: 500n,
        quotedOut: 498n,
        minOut: 498n,
      },
      {
        pool: POOL_S,
        tokenIn: USDC,
        tokenOut: USDT,
        amountIn: 500n,
        quotedOut: 498n,
        minOut: 498n,
      },
    ];
    const calls = buildSwapCalls(legs, { recipient: USER });
    const approves = calls.filter((c) => c.data.startsWith(APPROVE_SEL));
    expect(approves.length).toBe(1);
    expect(approveAmount(approves[0].data)).toBe(1000n);
    expect(calls.filter((c) => c.data.startsWith(SWAP_SEL)).length).toBe(2);
  });
});

describe('approve reset (USDT-style tokens)', () => {
  const leg: ExecLeg = {
    pool: POOL_S,
    tokenIn: USDC,
    tokenOut: USDT,
    amountIn: 1000n,
    quotedOut: 995n,
    minOut: 995n,
  };
  const approves = (allowance?: bigint) =>
    buildSwapCalls([leg], { recipient: USER, allowance: () => allowance })
      .filter((c) => c.data.startsWith(APPROVE_SEL))
      .map((c) => approveAmount(c.data));

  test('any nonzero read allowance resets to 0 first', () => {
    expect(approves(400n)).toEqual([0n, 1000n]);
    expect(approves(1000n)).toEqual([0n, 1000n]);
    expect(approves(5000n)).toEqual([0n, 1000n]);
  });
  test('zero or unread allowance keeps one approve', () => {
    expect(approves(0n)).toEqual([1000n]);
    expect(approves(undefined)).toEqual([1000n]);
  });
});
