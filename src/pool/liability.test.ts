import { describe, expect, test } from 'bun:test';
import { buildLegV1 as buildLeg } from '../../test/legFixture.js';
import { LIABILITY_SWAP_ENABLED_BIT } from '../abis/solidity.generated.js';
import type { PoolState } from '../amm/aimm.js';
// bun test: pins the pool-level LP settlement mirror (LED-A) against the contract source:
// PoolSolvencyLib.solvency/previewCap, PoolLiquidityLib.exitMu and swapLiability.
import { STABLE_PROFILE, sigmaSeed } from '../amm/profiles';
import {
  WAD,
  claimRate,
  covBitsOf,
  exitCap,
  exitMuTerm,
  exitValue,
  legCoverage,
  liabilitySwapEnabled,
  minLpAmountOut,
  poolSolvency,
  sameAssetExitRate,
} from './liability';
import {
  backendConvert,
  quoteSwapLiabilityAsync,
  quoteSwapLiabilityCoreAsync,
} from './liabilityQuote';

// Captured at load: an afterEach restores it (undefined would break later files' live reads).
const realFetch = globalThis.fetch;

const legOf = (symbol: string, reserves: number, liabilities: number) => ({
  symbol,
  reserves,
  liabilities,
  storageVersion: 7,
});

// Balanced stable core: USDC hub + two $1 spokes. Small size ⇒ no clamp, negligible impact.
function balancedState(): PoolState {
  const p = STABLE_PROFILE;
  const sigma = sigmaSeed('stable');
  return {
    base: 'USDC',
    legs: {
      AUDF: buildLeg('AUDF', 1, sigma, 1_000_000, 1_000_000, 2_000_000, 6, p, 0),
      NZDF: buildLeg('NZDF', 1, sigma, 1_000_000, 1_000_000, 2_000_000, 6, p, 0),
    },
    hub: {
      res: 2_000_000,
      liab: 2_000_000,
      vegaBps: 0,
      kappaCovBps: 0,
      storageVersion: 7,
      minLiquidity: 0,
    },
  };
}

describe('the one off-chain replica of pool-level settlement', () => {
  // A USDC hub (mark 1) and a spoke at mark 2: C = (R_hub + R_x·2) / (L_hub + L_x·2).
  const stateAt = (hubRes: number, hubLiab: number, xRes: number, xLiab: number, mark = 2) => ({
    base: 'USDC',
    legs: { X: buildLeg('X', mark, 300, xRes, xLiab, hubRes, 6, STABLE_PROFILE, 0) },
    hub: {
      res: hubRes,
      liab: hubLiab,
      vegaBps: 0,
      kappaCovBps: 0,
      storageVersion: 7,
      minLiquidity: 0,
    },
  });

  test('poolSolvency is Σ R·m / Σ L·m, marks in base per token', () => {
    expect(poolSolvency(stateAt(1_000, 1_000, 500, 500))).toBe(1);
    // NAV 900 + 400·2 = 1700 over claims 1000 + 500·2 = 2000.
    expect(poolSolvency(stateAt(900, 1_000, 400, 500))).toBeCloseTo(0.85, 12);
    // Surplus nets into C for every LP: 1100 + 600·2 over 2000.
    expect(poolSolvency(stateAt(1_100, 1_000, 600, 500))).toBeCloseTo(1.15, 12);
  });

  test('an unusable mark leaves NO rate (the chain reverts FeedUnavailable); an empty book reads 1', () => {
    expect(poolSolvency(stateAt(1_000, 1_000, 500, 500, 0))).toBeNull();
    expect(poolSolvency(stateAt(1_000, 1_000, 500, 500, Number.NaN))).toBeNull();
    expect(poolSolvency(stateAt(0, 0, 0, 0))).toBe(1);
  });

  test('A-1121: a 0/0 leg is skipped before its mark is read', () => {
    expect(poolSolvency(stateAt(900, 1_000, 0, 0, 0))).toBeCloseTo(0.9, 12);
  });

  test('A-1304: zero claim over stranded value is no rate', () => {
    expect(poolSolvency(stateAt(1_000, 0, 500, 0))).toBeNull();
  });

  test('exitValue = face · cap whatever c_leg (v14), for C < 1, C == 1 and C > 1', () => {
    // C < 1 on a leg that is covered on its own books.
    expect(exitValue(1_000, legCoverage(1_200, 1_000), 0.9)).toBeCloseTo(900, 9);
    // C == 1 on a covered leg pays face.
    expect(exitValue(1_000, legCoverage(1_000, 1_000), 1)).toBe(1_000);
    // A short leg (c_leg 0.8) still pays face·C; reserves bound delivery, not the rate.
    expect(exitValue(1_000, legCoverage(800, 1_000), 1.1)).toBeCloseTo(1_100, 9);
    expect(exitValue(1_000, legCoverage(800, 1_000), 0.95)).toBeCloseTo(950, 9);
    expect(exitValue(1_000, legCoverage(2_000, 1_000), 1.1)).toBeCloseTo(1_100, 9);
    // No liabilities: `exitMu` returns the cap.
    expect(exitValue(1_000, legCoverage(5, 0), 0.95)).toBeCloseTo(950, 9);
    // Unbounded cap: the leg's own c.
    expect(exitValue(1_000, 0.8, Number.POSITIVE_INFINITY)).toBeCloseTo(800, 9);
  });

  // ColdLPLib.exitMu (e3472d0f :259-283), branch by branch; v15 only moves the band to a limit.
  test('exitMuTerm mirrors every exitMu branch, refusals included', () => {
    const inf = Number.POSITIVE_INFINITY;
    // L = 0 or a healthy bounded cap: the cap, whatever c_leg.
    expect(exitMuTerm(inf, 0.7, { ok: false, ownMark: false })).toBe('cap');
    expect(sameAssetExitRate(0.5, 0.97)).toBe(0.97);
    expect(sameAssetExitRate(1.4, 0.97)).toBe(0.97);
    // Unbounded cap: c_leg.
    expect(sameAssetExitRate(0.8, inf, { ok: false })).toBe(0.8);
    // Degraded, own mark usable: the cap inside the band below lastGoodC, else refused.
    expect(sameAssetExitRate(0.5, 0.91, { ok: false, lastGoodC: 1 })).toBe(0.91);
    expect(exitMuTerm(0.5, 0.89, { ok: false, lastGoodC: 1 })).toBe('refused');
    expect(exitMuTerm(0.5, 0.89, { ok: false, lastGoodC: 0 })).toBe('refused'); // 0 reads 1
    // v15: a wider band (limit) pays the same cap.
    expect(exitMuTerm(0.5, 0.89, { ok: false, lastGoodC: 1, darkBandBps: 2_000 })).toBe('cap');
    // Own mark dark: hooked or hatch closed refuse.
    const dark = { ok: false, ownMark: false, lastGoodC: 1 };
    expect(exitMuTerm(0.6, 0.95, { ...dark, hatchOpen: true, hooked: true })).toBe('refused');
    expect(exitMuTerm(0.6, 0.95, dark)).toBe('refused');
    // Hatch open: min(c_leg, cap) when c_leg binds (even off the band) or the cap is in the band.
    expect(sameAssetExitRate(0.6, 0.95, { ...dark, hatchOpen: true })).toBe(0.6);
    expect(sameAssetExitRate(0.6, 0.7, { ...dark, hatchOpen: true })).toBe(0.6);
    expect(sameAssetExitRate(1.2, 0.95, { ...dark, hatchOpen: true })).toBe(0.95);
    expect(exitMuTerm(1.2, 0.7, { ...dark, hatchOpen: true })).toBe('refused');
    expect(exitValue(1_000, 0.6, 0.95, dark)).toBe(0);
  });

  test('the degraded cap is the sweep lower bound min(C_usable, min dark c_k)', () => {
    expect(exitCap(1_070, 1_000)).toBeCloseTo(1.07, 12);
    expect(exitCap(0, 0)).toBe(1);
    // Usable 100/100, dark leg R 30 / L 100: chain pays 0.3, never a stale stamp.
    expect(exitCap(100, 100, [0.3])).toBeCloseTo(0.3, 12);
    // Every leg over-covered: the bound is C_usable, not capped at 1.
    expect(exitCap(120, 100, [1.5])).toBeCloseTo(1.2, 12);
    // Claimless dark leg (c_k = ∞) and no usable claim: unbounded, exitMu pays c_leg.
    expect(exitCap(50, 0, [Number.POSITIVE_INFINITY])).toBe(Number.POSITIVE_INFINITY);
    expect(exitCap(0, 0, [0.4])).toBeCloseTo(0.4, 12);
  });
});

describe('liabilitySwapEnabled (flag bit gate)', () => {
  test('bit 5 of asset flags (PoolConstantsLib)', () => {
    expect(LIABILITY_SWAP_ENABLED_BIT).toBe(1 << 5);
    expect(liabilitySwapEnabled(1 << 5)).toBe(true);
    expect(liabilitySwapEnabled(0b111111)).toBe(true);
    expect(liabilitySwapEnabled(0b011111)).toBe(false);
  });
});

describe('quoteSwapLiabilityCoreAsync (pipeline order)', () => {
  const inLeg = legOf('AUDF', 1_000_000, 1_000_000);
  const outLeg = legOf('NZDF', 1_000_000, 1_000_000);
  function makeConvert(amountOut: number, markPrice = 1) {
    const convert = async (fairIn: number) => {
      void fairIn;
      return {
        amountOut,
        grossOut: amountOut,
        avgPrice: amountOut / Math.max(fairIn, 1e-9),
        midPrice: markPrice,
        markPrice,
        midPremiumBps: 0,
        netPremiumBps: 0,
        priceImpactBps: 0,
        spreadBps: 40,
        lpFeeBps: 0,
        protoFeeBps: 0,
        covTollBps: 0,
        debitToll: 0,
        creditToll: 0,
        route: ['AUDF', 'USDC', 'NZDF'],
      };
    };
    return convert;
  }

  test('route fees book before the receiver mints at the raised index', async () => {
    const base = makeConvert(9_900);
    const q = await quoteSwapLiabilityCoreAsync(inLeg, outLeg, 10_000, 1, async (fair) => ({
      ...(await base(fair)),
      grossOut: 10_000,
      lpFeeBps: 100,
      protoFeeBps: 100,
    }));
    expect(q?.lpFeeCredit).toBe(100);
    expect(q?.protoFeeCredit).toBe(100);
    expect(q?.indexOutWad).toBe(1.0001e18);
    expect(q?.lpAmountOut).toBeCloseTo(9_900 / 1.0001, 8);
  });

  test('the credit wall checks claims before deducting claim tolls', async () => {
    const base = makeConvert(10);
    const q = await quoteSwapLiabilityCoreAsync(
      inLeg,
      {
        ...outLeg,
        reserves: 100,
        liabilities: 100,
        covBits: 45,
      },
      20,
      1,
      async (fair) => ({ ...(await base(fair)), creditToll: 10 }),
    );
    expect(q).toBeNull();
  });

  test('balanced legs at mark: no haircuts, conversion passes through unclamped', async () => {
    const q = await quoteSwapLiabilityCoreAsync(inLeg, outLeg, 10_000, 1, makeConvert(9_990));
    expect(q?.liabIn).toBe(10_000);
    expect(q?.fairIn).toBe(10_000);
    expect(q?.markCap).toBeCloseTo(10_000 * 1, 6);
    expect(q?.markCapBinding).toBe(false);
    expect(q?.conv).toBe(9_990);
    expect(q?.liabOut).toBeCloseTo(9_990, 6);
    expect(q?.lpAmountOut).toBeCloseTo(9_990, 6);
    // Impact vs the 1:1-face baseline is exactly the conversion shortfall.
    expect(q?.impactBps).toBeCloseTo((1 - 9_990 / 10_000) * 1e4, 6);
    expect(q?.haircutInBps).toBe(0);
  });

  test('Lemma B clamp: conv quoted past the oracle mark is capped at fairIn·markPrice (:442)', async () => {
    // 2% skew premium quoted over a 1.0 mark ⇒ cap binds at 1% over face... here mark 1.0, fair 10k.
    const q = await quoteSwapLiabilityCoreAsync(inLeg, outLeg, 10_000, 1, makeConvert(10_400, 1));
    expect(q?.markCapBinding).toBe(true);
    expect(q?.conv).toBe(10_000); // fairIn · markPrice
    expect(q?.liabOut).toBe(10_000);
    expect(q?.markClampBps).toBeCloseTo(((10_400 - 10_000) / 10_400) * 1e4, 6);
  });

  test('the burn settles at pool C BEFORE conversion, never at c_leg', async () => {
    // A 20% under-covered in-leg in a pool at C = 0.95 settles at 0.95: the leg's own deficit is
    // inventory location, not loss.
    const shortIn = { ...inLeg, reserves: 800_000 };
    let sawFairIn = 0;
    const q = await quoteSwapLiabilityCoreAsync(shortIn, outLeg, 10_000, 0.95, async (fairIn) => {
      sawFairIn = fairIn;
      return makeConvert(9_490)(fairIn);
    });
    expect(q?.fairIn).toBeCloseTo(9_500, 9);
    expect(sawFairIn).toBeCloseTo(9_500, 9);
    expect(q?.haircutIn).toBeCloseTo(500, 9);
    expect(q?.poolC).toBe(0.95);
    // A-1000: the out leg is a FACE book, so the token conversion is re-denominated: conv / C.
    expect(q?.liabOut).toBeCloseTo(9_490 / 0.95, 6);
  });

  test('at C > 1 there is no haircut and the burn converts its surplus-backed claim', async () => {
    const q = await quoteSwapLiabilityCoreAsync(inLeg, outLeg, 10_000, 1.02, makeConvert(10_190));
    expect(q?.fairIn).toBeCloseTo(10_200, 9);
    expect(q?.haircutIn).toBe(0);
    expect(q?.liabOut).toBeCloseTo(10_190 / 1.02, 6);
  });

  test('NO output-leg haircut: an under-covered destination is credited at C, not token-face', async () => {
    const shortOut = { ...outLeg, reserves: 750_000 };
    const q = await quoteSwapLiabilityCoreAsync(inLeg, shortOut, 10_000, 1, makeConvert(9_990));
    expect(q?.liabOut).toBe(9_990);
  });

  test('zero-output guard and a missing rate both resolve null', async () => {
    expect(await quoteSwapLiabilityCoreAsync(inLeg, outLeg, 10_000, 1, makeConvert(0))).toBeNull();
    expect(
      await quoteSwapLiabilityCoreAsync(inLeg, outLeg, 10_000, Number.NaN, makeConvert(9_990)),
    ).toBeNull();
  });

  test('burn past live liabilities reverts to null (:429)', async () => {
    expect(
      await quoteSwapLiabilityCoreAsync(inLeg, outLeg, inLeg.liabilities + 1, 1, makeConvert(1)),
    ).toBeNull();
    expect(
      await quoteSwapLiabilityCoreAsync({ ...inLeg, liabilities: 0 }, outLeg, 1, 1, makeConvert(1)),
    ).toBeNull();
  });

  test('share indices convert shares ↔ face on both legs', async () => {
    const idx = WAD * 1.05;
    const q = await quoteSwapLiabilityCoreAsync(
      { ...inLeg, indexWad: idx },
      { ...outLeg, indexWad: idx },
      10_000, // shares
      1,
      makeConvert(10_450), // 10k face · 1.05 → face out
    );
    expect(q?.liabIn).toBeCloseTo(10_500, 6); // 10_000 · 1.05
    expect(q?.lpAmountOut).toBeCloseTo(10_450 / 1.05, 4); // face back to shares
  });
});

describe('quoteSwapLiabilityAsync (backend POST /v1/quote-path)', () => {
  const meta = {
    addressOf: () => null,
    decimalsOf: () => 6,
  };
  const backendOpts = {
    meta,
    baseDecimals: 6,
    backendBase: 'https://q.example/v1',
    poolAddress: '0xPoolAddr',
  };

  const quoteWire = (amountOutRaw: bigint, midWad = 10n ** 18n) => ({
    amount_out: `0x${amountOutRaw.toString(16)}`,
    gross_out: `0x${amountOutRaw.toString(16)}`,
    avg_price: `0x${midWad.toString(16)}`,
    mid_price: `0x${midWad.toString(16)}`,
    mark_price: `0x${midWad.toString(16)}`,
    spread_pbps: 40,
    cov_toll: '0x0',
    proto_fee: '0x0',
    lp_fee: '0x0',
    debit_toll: '0x0',
    credit_toll: '0x0',
  });

  test('balanced pool: spoke cross settles ONCE over POST /v1/quote-path, never clamps', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    // @ts-expect-error stub fetch
    globalThis.fetch = async (url: string, init: { body?: string }) => {
      calls.push({ url: String(url), body: JSON.parse(init.body ?? '{}') });
      return {
        ok: true,
        headers: new Headers(),
        text: async () => JSON.stringify(quoteWire(5_000_000_000n)),
      };
    };
    try {
      const state = balancedState();
      const inLeg = legOf('AUDF', 1_000_000, 1_000_000);
      const q = await quoteSwapLiabilityAsync(
        state,
        inLeg,
        legOf('NZDF', 1_000_000, 1_000_000),
        5_000,
        backendOpts,
      );
      expect(q?.markCapBinding).toBe(false);
      expect(q?.convQuoted).toBeCloseTo(5_000, 6);
      expect(q?.haircutIn).toBe(0);

      // A cross is ONE settlement, not two leg quotes summed: exactly one POST, to /quote-path,
      // carrying the pool and the pair; the backend walks the path. The spread comes back whole.
      expect(calls).toHaveLength(1);
      expect(calls[0].url.endsWith('/quote-path')).toBe(true);
      expect([calls[0].body.token_in, calls[0].body.token_out]).toEqual(['AUDF', 'NZDF']);
      const pool = calls[0].body.pool as {
        base: string;
        base_decimals: number;
        addr: string | null;
      };
      expect(pool.base).toBe(state.base);
      expect(pool.base_decimals).toBe(backendOpts.baseDecimals);
      // Served mode prices the pool from chain by this address; an address-less body reads HALTED.
      expect(pool.addr).toBe(backendOpts.poolAddress);
      // Half of ONE 40 pbps path spread. Two summed leg quotes would have landed at 0.4.
      expect(q?.convSpreadBps).toBeCloseTo(40 / 100 / 2, 9);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('an under-covered in-leg in a whole pool settles at C = 1, not at its own 60%', async () => {
    // @ts-expect-error stub fetch
    globalThis.fetch = async () => ({
      ok: true,
      headers: new Headers(),
      text: async () => JSON.stringify(quoteWire(9_990_000_000n)),
    });
    try {
      const state = balancedState(); // C = 1 across the pool
      const inLeg = legOf('AUDF', 600_000, 1_000_000); // the leg alone is 40% short
      const outLeg = legOf('NZDF', 1_000_000, 1_000_000);
      const q = await quoteSwapLiabilityAsync(state, inLeg, outLeg, 10_000, backendOpts);
      expect(q?.poolC).toBe(1);
      expect(q?.haircutIn).toBe(0);
      expect(q?.fairIn).toBe(10_000);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe('backendConvert: one pool-shaped /quote-path per pair', () => {
  const meta = { addressOf: () => null, decimalsOf: () => 6 };
  const wad = (x: number) => `0x${BigInt(Math.round(x * 1e18)).toString(16)}`;
  const hex = (n: bigint) => `0x${n.toString(16)}`;

  // 18-decimal spoke, 6-decimal base, hub 2M human. Mid 1.
  const state = (): PoolState => ({
    base: 'USDC',
    legs: {
      WMON: buildLeg(
        'WMON',
        1,
        sigmaSeed('stable'),
        1_000_000,
        1_000_000,
        2_000_000,
        18,
        STABLE_PROFILE,
        0,
      ),
      AUDF: buildLeg(
        'AUDF',
        1,
        sigmaSeed('stable'),
        1_000_000,
        1_000_000,
        2_000_000,
        6,
        STABLE_PROFILE,
        0,
      ),
    },
    hub: {
      res: 2_000_000,
      liab: 2_000_000,
      vegaBps: 0,
      kappaCovBps: 0,
      storageVersion: 7,
      minLiquidity: 0,
    },
  });

  const run = async (
    tokenIn: string,
    tokenOut: string,
    outRaw: bigint,
    mark = 1,
    amount = 1_000,
  ) => {
    const calls: Record<string, unknown>[] = [];
    // @ts-expect-error stub fetch
    globalThis.fetch = async (_u: string, init: { body?: string }) => {
      calls.push(JSON.parse(init.body ?? '{}'));
      return {
        ok: true,
        headers: new Headers(),
        text: async () =>
          JSON.stringify({
            amount_out: hex(outRaw),
            gross_out: hex(outRaw),
            avg_price: wad(1),
            mid_price: wad(1),
            mark_price: wad(mark),
            spread_pbps: 0,
            cov_toll: '0x0',
            proto_fee: '0x0',
            lp_fee: '0x0',
          }),
      };
    };
    try {
      const q = await backendConvert(state(), tokenIn, tokenOut, {
        meta,
        baseDecimals: 6,
        backendBase: 'https://q.example/v1',
        poolAddress: '0xPoolAddr',
      })(amount);
      return {
        q,
        body: calls[0] as {
          token_in: string;
          token_out: string;
          amount_in: string;
          pool: { base_reserves: string; base_decimals: number; spokes: { token: string }[] };
        },
      };
    } finally {
      globalThis.fetch = realFetch;
    }
  };

  test('SELL 18-spoke into a 6-base: the pool wire + amount_in at 18, out decoded at 6', async () => {
    const { q, body } = await run('WMON', 'USDC', 999n * 10n ** 6n);
    expect([body.token_in, body.token_out]).toEqual(['WMON', 'USDC']);
    expect(Number(BigInt(body.amount_in)) / 1e18).toBeCloseTo(1_000, 6);
    expect(Number(BigInt(body.pool.base_reserves)) / 1e6).toBeCloseTo(2_000_000, 0);
    expect(body.pool.spokes.map((s) => s.token)).toEqual(['WMON', 'AUDF']);
    expect(q?.amountOut).toBeCloseTo(999, 9);
    expect(q?.avgPrice).toBeCloseTo(0.999, 9);
  });

  test('BUY the 18-spoke with 6-base: amount_in at 6, out decoded at 18', async () => {
    const { q, body } = await run('USDC', 'WMON', 999n * 10n ** 18n);
    expect(Number(BigInt(body.amount_in)) / 1e6).toBeCloseTo(1_000, 6);
    expect(q?.amountOut).toBeCloseTo(999, 9);
  });

  test('a response at the wrong scale resolves null instead of minting a quote', async () => {
    // 999 raw at 18 decimals while USDC is 6: 1e-15 of a fill
    expect((await run('WMON', 'USDC', 999n)).q).toBeNull();
  });

  test('a cross 18-spoke -> 6-spoke is one path request, out decoded at the out-spoke', async () => {
    const { q, body } = await run('WMON', 'AUDF', 999n * 10n ** 6n);
    expect([body.token_in, body.token_out]).toEqual(['WMON', 'AUDF']);
    expect(Number(BigInt(body.amount_in)) / 1e18).toBeCloseTo(1_000, 6);
    expect(q?.amountOut).toBeCloseTo(999, 9);
    expect(q?.route).toEqual(['WMON', 'AUDF']);
  });

  test('a cross 6-spoke -> 18-spoke: out decoded at 18', async () => {
    const { q, body } = await run('AUDF', 'WMON', 999n * 10n ** 18n);
    expect(Number(BigInt(body.amount_in)) / 1e6).toBeCloseTo(1_000, 6);
    expect(q?.amountOut).toBeCloseTo(999, 9);
  });

  test('the sent amount decodes at the INPUT decimals (18), not the output (6)', async () => {
    // 1.5e-6 WMON in, 1 raw AUDF (1e-6) out: avg 2/3. Rounding the input at 6 decimals gives 2e-6 -> 0.5.
    const { q } = await run('WMON', 'AUDF', 1n, 1, 1.5e-6);
    expect(q?.avgPrice).toBeCloseTo(2 / 3, 9);
  });

  test('a null conversion makes the liability quote null, not a throw', async () => {
    const inLeg = {
      symbol: 'WMON',
      reserves: 1_000_000,
      liabilities: 1_000_000,
      storageVersion: 7,
    };
    const outLeg = {
      symbol: 'AUDF',
      reserves: 1_000_000,
      liabilities: 1_000_000,
      storageVersion: 7,
    };
    const q = await quoteSwapLiabilityCoreAsync(inLeg, outLeg, 1_000, 1, async () => null);
    expect(q).toBeNull();
  });
});

describe('minLpAmountOut (applySlip semantics, rounds DOWN)', () => {
  test('0.5% default guard', () => {
    expect(minLpAmountOut(1_000_001n, 0.005)).toBe(995_000n); // floor(1000001·0.995)
    expect(minLpAmountOut(1_000_000n, 0.005)).toBe(995_000n);
  });
  test('zero slip is identity; invalid slip throws like planToLegs', () => {
    expect(minLpAmountOut(123n, 0)).toBe(123n);
    expect(() => minLpAmountOut(123n, 1)).toThrow();
    expect(() => minLpAmountOut(123n, Number.NaN)).toThrow();
  });
});

describe('covBitsOf: what an absent coverage word means for a wall check', () => {
  test('as read; 0 only on a whitelisted v1 layout (5..9); null (refuse) on everything else', () => {
    expect(covBitsOf({ covBits: 45 })).toBe(45);
    expect(covBitsOf({ covBits: 0, storageVersion: 12 })).toBe(0);
    for (const v of [5, 7, 9]) expect(covBitsOf({ storageVersion: v })).toBe(0);
    for (const v of [12, 13, 4, 10, 1, 0]) expect(covBitsOf({ storageVersion: v })).toBeNull();
    expect(covBitsOf({})).toBeNull();
  });
});

describe('claimRate: the chain word first, the book model as the fallback', () => {
  test('solvencyCWad with ok prices at the chain rate; without it, or degraded, the model', () => {
    const st = {
      base: 'USDC',
      legs: { X: buildLeg('X', 2, 300, 500, 500, 1_000, 6, STABLE_PROFILE, 0) },
      hub: {
        res: 1_000,
        liab: 1_000,
        vegaBps: 0,
        kappaCovBps: 0,
        storageVersion: 7,
        minLiquidity: 0,
      },
    };
    const model = poolSolvency(st);
    expect(claimRate(st)).toBe(model);
    expect(claimRate({ ...st, solvencyCWad: 9n * 10n ** 17n, solvencyOk: true })).toBe(0.9);
    expect(claimRate({ ...st, solvencyCWad: 9n * 10n ** 17n })).toBe(0.9);
    expect(claimRate({ ...st, solvencyCWad: 9n * 10n ** 17n, solvencyOk: false })).toBe(model);
    expect(claimRate({ ...st, solvencyCWad: 0n, solvencyOk: true })).toBeNull();
  });
});
