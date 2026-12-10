/**
 * Wire contract: the SDK types against bodies recorded from the live back, with strict schemas
 * (an extra key or a missing one fails). Each schema is tied to its SDK type at compile time
 * (`Same<>`, checked by tsgo), so the type, the schema and the recorded body cannot drift apart.
 *
 * Re-record after a back change (then fix the types until this passes):
 *   curl -s 'https://api.btr.markets/v1/pools/btr-core/params?chainId=143' | jq . > src/types/__fixtures__/params-btr-core.143.json
 *   curl -s 'https://api.btr.markets/v1/summary?chainId=143&window=24h' | jq . > src/types/__fixtures__/summary-24h.143.json
 */
import { describe, expect, test } from 'bun:test';
import params from './__fixtures__/params-btr-core.143.json' with { type: 'json' };
import summary from './__fixtures__/summary-24h.143.json' with { type: 'json' };
import {
  METRICS_WINDOWS,
  type PoolRiskParams,
  type ProtocolMetricsSummary,
} from './protocol-metrics.js';

// ── strict schema DSL ──────────────────────────────────────────────────────────
type Check = (v: unknown, at: string, errs: string[]) => void;
interface S<T> {
  readonly _t?: T;
  readonly check: Check;
}
/** TS-optional key. `served`: the live back sends it (absent = error); `legacy`: may be absent. */
interface Opt<T> extends S<T> {
  readonly opt: 'served' | 'legacy';
}
type Infer<X> = X extends S<infer T> ? T : never;

const prim = <T>(kind: string, ok: (v: unknown) => boolean): S<T> => ({
  check: (v, at, errs) => {
    if (!ok(v)) errs.push(`${at}: want ${kind}, got ${JSON.stringify(v)}`);
  },
});
const num = prim<number>('number', (v) => typeof v === 'number' && Number.isFinite(v));
const str = prim<string>('string', (v) => typeof v === 'string');
const bool = prim<boolean>('boolean', (v) => typeof v === 'boolean');
const unknownS: S<unknown> = { check: () => {} };
const lit = <const L extends readonly string[]>(...ls: L): S<L[number]> =>
  prim(ls.join('|'), (v) => ls.includes(v as string));
const nul = <T>(s: S<T>): S<T | null> => ({
  check: (v, at, errs) => v !== null && s.check(v, at, errs),
});
const arr = <T>(s: S<T>): S<T[]> => ({
  check: (v, at, errs) => {
    if (!Array.isArray(v)) return void errs.push(`${at}: want array`);
    v.forEach((x, i) => s.check(x, `${at}[${i}]`, errs));
  },
});
const pair = <T>(s: S<T>): S<[T, T]> => ({
  check: (v, at, errs) => {
    if (!Array.isArray(v) || v.length !== 2) return void errs.push(`${at}: want [x, y]`);
    v.forEach((x, i) => s.check(x, `${at}[${i}]`, errs));
  },
});
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const rec = <T>(s: S<T>): S<Record<string, T>> => ({
  check: (v, at, errs) => {
    if (!isObj(v)) return void errs.push(`${at}: want object`);
    for (const [k, x] of Object.entries(v)) s.check(x, `${at}.${k}`, errs);
  },
});
const served = <T>(s: S<T>): Opt<T> => ({ ...s, opt: 'served' });
const legacy = <T>(s: S<T>): Opt<T> => ({ ...s, opt: 'legacy' });

type Shape = Record<string, S<unknown>>;
type OptKeys<P extends Shape> = { [K in keyof P]: P[K] extends Opt<unknown> ? K : never }[keyof P];
type ObjOf<P extends Shape> = { [K in Exclude<keyof P, OptKeys<P>>]: Infer<P[K]> } & {
  [K in OptKeys<P>]?: Infer<P[K]>;
};
function fields(
  shape: Shape,
  v: Record<string, unknown>,
  at: string,
  errs: string[],
  rest?: RegExp,
) {
  for (const [k, s] of Object.entries(shape)) {
    if (k in v) s.check(v[k], `${at}.${k}`, errs);
    else if ((s as Opt<unknown>).opt !== 'legacy') errs.push(`${at}.${k}: missing`);
  }
  for (const k of Object.keys(v))
    if (!(k in shape) && !rest?.test(k)) errs.push(`${at}.${k}: not in the SDK type`);
}
const obj = <P extends Shape>(shape: P): S<ObjOf<P>> => ({
  check: (v, at, errs) =>
    isObj(v) ? fields(shape, v, at, errs) : void errs.push(`${at}: want object`),
});
/** `obj` plus `h<n>` keys (markout horizons). */
const horizons = <P extends Shape, H>(
  shape: P,
  h: S<H>,
): S<ObjOf<P> & { [k: `h${number}`]: H }> => ({
  check: (v, at, errs) => {
    if (!isObj(v)) return void errs.push(`${at}: want object`);
    fields(shape, v, at, errs, /^h\d+$/);
    for (const k of Object.keys(v)) if (/^h\d+$/.test(k)) h.check(v[k], `${at}.${k}`, errs);
  },
});

/** Deep identity after flattening interfaces and intersections into plain object types. */
type Flat<T> = T extends object ? { [K in keyof T]: Flat<T[K]> } : T;
type Same<A, B> = (<X>() => X extends Flat<A> ? 1 : 2) extends <X>() => X extends Flat<B> ? 1 : 2
  ? true
  : false;
const same = <_ extends true>() => {};

function strict<T>(s: S<T>, v: unknown): string[] {
  const errs: string[] = [];
  s.check(v, '$', errs);
  return errs;
}

// ── /v1/pools/{tag}/params ─────────────────────────────────────────────────────
const gate = lit('ok', 'paused', 'stale', 'dead', 'uncertain', 'unreadable');
const legParams = obj({
  token: str,
  anchor: nul(str),
  curve: obj({
    id: num,
    preset: nul(str),
    segments: nul(num),
    dispRefBps: nul(num),
    wall: nul(bool),
    words: nul(arr(str)),
  }),
  minFeeBps: num,
  minDispBps: num,
  vegaBps: num,
  kappaBps: num,
  covBits: nul(num),
  kneeBits: nul(num),
  covMinBps: nul(num),
  covTargetBps: nul(num),
  covFlatBps: nul(num),
  covMaxBps: nul(num),
  kappaPosBps: nul(num),
  kneeCovBps: nul(num),
  kappaKneeBps: nul(num),
  fitThetaBps: nul(num),
  depositCap: nul(num),
  maxLiabWeightBps: num,
  minLiquidity: num,
  minLiquidityRaw: str,
  flags: obj({
    raw: num,
    halted: bool,
    anchorHalt: nul(bool),
    knee: bool,
    swaps: bool,
    swapGated: bool,
    coop: bool,
    liabilitySwaps: bool,
    flash: bool,
    exotic: bool,
    depositGated: bool,
    pegged: bool,
    classRows: bool,
  }),
  family: nul(num),
  classRows: nul(rec(obj({ pack: num, kappaCovBps: num, refBandBps: nul(num), minFeePbps: num }))),
  hooked: nul(bool),
  oracle: nul(
    obj({
      feedId: nul(str),
      primary: nul(str),
      lane: nul(num),
      mode: lit('external', 'internal'),
      quoteUnit: lit('anchor', 'unitOfAccount'),
      refBandBps: nul(num),
      depegCode: num,
      gate,
      halted: nul(bool),
      ttlSecs: nul(num),
      maxDevBps: nul(num),
      sigmaFloorBps: nul(num),
    }),
  ),
  hook: nul(
    obj({
      target: str,
      preOutflow: bool,
      curve: nul(
        obj({ tMin: str, t0: str, l0Bps: num, lMinBps: num, wBps: num, maxDeployed: str }),
      ),
      maxCacheAge: nul(num),
      lastSync: nul(num),
      venue: nul(
        obj({
          kind: lit('aaveV3', 'erc4626'),
          name: str,
          market: str,
          position: str,
          supplyApr: nul(num),
        }),
      ),
      book: nul(
        obj({
          reserves: num,
          deployed: num,
          liquid: num,
          deployedRatio: nul(num),
          liquidRatio: nul(num),
          nav: nul(num),
          tMin: nul(num),
          maxDeployed: nul(num),
          uncapped: nul(bool),
          idle: nul(lit('belowTMin', 'capZero')),
        }),
      ),
      rewards: nul(
        arr(
          obj({
            token: str,
            symbol: nul(str),
            decimals: num,
            unclaimed: num,
            claimable: num,
            pending: num,
          }),
        ),
      ),
    }),
  ),
});
const poolParams = obj({
  chainId: num,
  block: num,
  asOf: num,
  ageSecs: served(num),
  ageMs: served(num),
  behind: served(bool),
  staleSecs: legacy(num),
  fit: nul(obj({ ageS: num, maxAgeS: num, stale: bool })),
  pool: obj({
    tag: str,
    address: str,
    storageVersion: nul(num),
    base: nul(str),
    legs: num,
    listed: num,
    protoSharePct: nul(num),
    flowCooldownSecs: nul(num),
    exitTollWad: nul(str),
    lastGoodC: nul(num),
    depositCap: nul(num),
    depositCapUniform: bool,
    maxLiabWeightBps: nul(num),
    halted: num,
    poolHalt: nul(obj({ raw: num, flashKill: bool, coopKill: bool, redirect: bool })),
    swapsOff: num,
    closed: num,
    swapGated: num,
    flashOn: num,
    depositGated: num,
    feedGated: num,
  }),
  legs: rec(nul(legParams)),
});
same<Same<Infer<typeof poolParams>, PoolRiskParams>>();

// ── /v1/summary ────────────────────────────────────────────────────────────────
const yieldRates = {
  feeApr: nul(num),
  strategyApr: nul(num),
  tollApr: nul(num),
  apr: nul(num),
  apy: nul(num),
  liabilitiesUsd: nul(num),
  rateBaseUsd: nul(num),
  hooked: nul(bool),
  apyBasis: served(nul(lit('measured', 'forwardDaily'))),
};
const aprCoverage = {
  aprKnownLegs: served(num),
  aprTotalLegs: served(num),
  aprPartial: served(nul(num)),
  missing: served(arr(obj({ asset: str, reason: str }))),
};
const fees = {
  tvlUsd: nul(num),
  volumeUsd: nul(num),
  swapCount: nul(num),
  lpFeesUsd: nul(num),
  protoFeesUsd: nul(num),
  tollUsd: served(nul(num)),
  deployedRatio: nul(num),
  deployedUsd: served(nul(num)),
};
const split = {
  feesUsd: served(nul(num)),
  revenueUsd: served(nul(num)),
  protocolSharePct: served(nul(num)),
};
const asset = obj({
  ...yieldRates,
  ...fees,
  stale: bool,
  symbol: str,
  token: nul(str),
  strategyId: legacy(str),
  tier: served(lit('stable', 'other')),
  coverage: nul(num),
  skew: legacy(nul(num)),
  utilization: nul(num),
  feeAvgBps: nul(num),
  oracleAgeSec: nul(num),
  hookCurve: served(
    nul(
      obj({
        tMin: num,
        t0: num,
        l0Bps: num,
        lMinBps: num,
        wBps: num,
        maxDeployed: nul(num),
      }),
    ),
  ),
  venueApr: nul(num),
  windowMs: nul(num),
  hookWindowMs: nul(num),
  hookYieldUsd: served(nul(num)),
  hookYieldPartial: served(bool),
  hookRateReason: served(nul(str)),
  hookRateSource: served(nul(lit('realized', 'venue_spot'))),
  feeBasis: served(nul(lit('window', 'floor24h'))),
  aprReason: served(nul(str)),
});
const routePair = obj({
  in: str,
  out: str,
  volumeUsd: nul(num),
  swaps: num,
  unpricedSwaps: num,
  lpFeesUsd: nul(num),
  protoFeesUsd: nul(num),
  tollUsd: nul(num),
});
const markoutHorizon = obj({
  p50: nul(num),
  vw: nul(num),
  p05: nul(num),
  asUsd: nul(num),
  driftUsd: nul(num),
  n: num,
  eligible: num,
  min: legacy(nul(obj({ bps: num, tx: str }))),
  windowMs: pair(num),
  reason: str,
});
const markout = horizons(
  {
    swaps: num,
    unmeasured: num,
    lagBps: obj({ p50: nul(num), vw: nul(num) }),
    pnlUsd: obj({ lag: nul(num), as: nul(num), drift: nul(num) }),
    refs: legacy(arr(rec(unknownS))),
  },
  markoutHorizon,
);
const byTier = <T>(s: S<T>) => obj({ stable: s, other: s });
const lagH = obj({
  n: num,
  p50Ms: nul(num),
  p95Ms: nul(num),
  reverted: num,
  pending: num,
  pendingMaxAgeMs: nul(num),
});
const riskShape = {
  coverage: nul(num),
  minLegCoverage: nul(num),
  legsBelowPar: num,
  legs: num,
  deployedRatio: nul(num),
  deployedUsd: nul(num),
  tvlUsd: nul(num),
  legsByTier: byTier(num),
  legsBelowParByTier: byTier(num),
  minLegCoverageByTier: byTier(nul(num)),
  worstShortfallBps: byTier(nul(num)),
  absSkewBps: nul(obj({ lw: nul(num), median: nul(num) })),
  oracleAgeSec: nul(obj({ p50: nul(num), p95: nul(num), max: nul(num) })),
  markout: nul(markout),
  markoutLead: nul(markout),
};
const markLagLead = nul(
  obj({ definition: str, assets: arr(obj({ feed: str, src: nul(str), h1: lagH, h24: lagH })) }),
);
/** Per pool the total-only keys are absent; on `riskTotal` they are served. */
const risk = (total: boolean) => {
  const o = total ? served : legacy;
  return obj({ ...riskShape, markLagLead: o(markLagLead), windowMs: o(num), asOf: o(num) });
};
/** `previous` pools carry no `risk` (and empty routes); the live ones do. */
const pool = (current: boolean) =>
  obj({
    ...yieldRates,
    ...aprCoverage,
    ...fees,
    ...split,
    stale: bool,
    tag: str,
    address: str,
    label: legacy(str),
    coverageAvg: legacy(nul(num)),
    skew: legacy(nul(num)),
    utilization: legacy(nul(num)),
    status: served(str),
    generation: served(nul(str)),
    readOnly: served(bool),
    routes: served(arr(routePair)),
    routesOrigin: served(arr(routePair)),
    risk: (current ? served : legacy)(nul(risk(false))),
    assets: arr(asset),
  });
const protocol = obj({
  ...yieldRates,
  ...aprCoverage,
  ...fees,
  ...split,
  swapsClosedThroughMs: legacy(nul(num)),
  coverageAvg: legacy(nul(num)),
  utilization: legacy(nul(num)),
});
const summarySchema = obj({
  chainId: num,
  window: nul(lit(...METRICS_WINDOWS)),
  windowMs: num,
  inceptionMs: served(nul(num)),
  asOf: num,
  source: lit('live', 'empty'),
  stale: bool,
  staleAgeMs: served(nul(num)),
  protocol,
  pools: arr(pool(true)),
  riskTotal: served(nul(risk(true))),
  previous: served(
    nul(
      obj({
        windowMs: num,
        asOf: num,
        source: lit('live', 'empty'),
        protocol,
        pools: arr(pool(false)),
      }),
    ),
  ),
});
same<Same<Infer<typeof summarySchema>, ProtocolMetricsSummary>>();

describe('wire contract vs recorded live bodies', () => {
  test('/v1/pools/btr-core/params: strict, no extra or missing key', () => {
    expect(strict(poolParams, params)).toEqual([]);
    // The recording is a v14 pool: the fields v14 dropped must stay dropped.
    expect(params.pool.storageVersion).toBe(14);
    expect(Object.keys(params.legs).length).toBe(params.pool.legs);
  });

  test('/v1/summary: strict, no extra or missing key', () => {
    expect(strict(summarySchema, summary)).toEqual([]);
    expect(summary.pools.length).toBeGreaterThan(0);
    expect(summary.riskTotal).not.toBeNull();
  });

  test('the schema is strict: an extra key and a missing key both fail', () => {
    const leg = Object.values(params.legs)[0] as Record<string, unknown>;
    const extra = { ...params, legs: { X: { ...leg, refGate: 'ok' } } };
    expect(strict(poolParams, extra)).toEqual(['$.legs.X.refGate: not in the SDK type']);
    const { minLiquidityRaw: _, ...short } = leg;
    expect(strict(poolParams, { ...params, legs: { X: short } })).toEqual([
      '$.legs.X.minLiquidityRaw: missing',
    ]);
    const { riskTotal: __, ...noRisk } = summary;
    expect(strict(summarySchema, noRisk)).toEqual(['$.riskTotal: missing']);
  });
});
