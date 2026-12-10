/** Shared collector ↔ SDK ↔ front protocol-metrics contract. */

/** `all` = since inception (the back reaches 20 y behind and clamps to the first row); last so the list stays ascending. */
export const METRICS_WINDOWS = ['1h', '6h', '12h', '24h', '48h', '7d', '30d', 'all'] as const;
export type MetricsWindow = (typeof METRICS_WINDOWS)[number];
export const METRICS_WINDOW_MS: Readonly<Record<MetricsWindow, number>> = {
  '1h': 3600_000,
  '6h': 6 * 3600_000,
  '12h': 12 * 3600_000,
  '24h': 24 * 3600_000,
  '48h': 48 * 3600_000,
  '7d': 7 * 24 * 3600_000,
  '30d': 30 * 24 * 3600_000,
  all: 20 * 365 * 24 * 3600_000,
};
/** Dropdown text of a window. */
export const metricsWindowLabel = (w: MetricsWindow): string => (w === 'all' ? 'All time' : w);
/** Dense column / tile suffix (`APR · All`). */
export const metricsWindowTag = (w: MetricsWindow): string => (w === 'all' ? 'All' : w);
export const DEFAULT_METRICS_WINDOW: MetricsWindow = '48h';
export type MetricsGrain = '1m' | '2m' | '5m' | '15m' | '30m' | '1h' | '4h' | '1d' | '7d';
export type MetricsSource = 'live' | 'empty';

/**
 * Grain per window, shared by the collector and the front so a bucket means one thing.
 * Every table underneath is minute-floored ⇒ 1m is the floor (60 buckets is the practical
 * minimum for a 1h view). Everything else lands near ~200 buckets per full view: points
 * are latency AND cache lifetime: a coarse bucket can be served from the edge cache far
 * longer than a fresh one. A finer view is a zoom away: narrow `from..to` and the span
 * picks the finer grain itself.
 */
export const METRICS_WINDOW_GRAIN: Readonly<Record<MetricsWindow, MetricsGrain>> = {
  '1h': '1m', // 60 pts: table floor, cannot go finer
  '6h': '2m', // 180
  '12h': '5m', // 144
  '24h': '5m', // 288
  '48h': '15m', // 192
  '7d': '30m', // 336
  '30d': '4h', // 180
  all: '1d', // daily while the span is <= 400 d, then weekly (`grainForSpan`)
};

/** Past this span a daily bucket would exceed ~400 points; weekly takes over (the back's ladder). */
const DAILY_MAX_SPAN_MS = 400 * 24 * 3600_000;

/** Grain for a free-form from..to span. Requires METRICS_WINDOWS to stay ascending. */
export function grainForSpan(spanMs: number): MetricsGrain {
  if (spanMs > DAILY_MAX_SPAN_MS) return '7d';
  for (const w of METRICS_WINDOWS)
    if (spanMs <= METRICS_WINDOW_MS[w]) return METRICS_WINDOW_GRAIN[w];
  return '1d';
}

export type ProtocolTimeseriesMetric =
  | 'vol.usd'
  | 'vol.usd.asset'
  | 'swap.count'
  | 'swap.traders'
  | 'fee.lp.usd'
  | 'fee.proto.usd'
  | 'fee.total.usd'
  | 'fee.toll.usd'
  | 'apr.fee'
  | 'apr.strategy'
  | 'hook.yield.usd'
  | 'tvl.usd'
  | 'depth.usd'
  | 'reserves.usd'
  | 'debt.usd'
  | 'cov.c'
  | 'skew.bps'
  | 'util.liq'
  | 'deployed.ratio'
  | 'oracle.age'
  | 'mm.fee.paid'
  | 'mm.spread.avg'
  | 'mm.spread.quoted'
  | 'holders.active'
  | 'holders.lp.usd'
  | ProtocolLiquidityMetric;

/** LP flow taxonomy (dex_liquidity_1m). Also served as timeseries; the paged bucket
 *  listing stays on GET /v1/liquidity. */
export type ProtocolLiquidityMetric = 'liq.dep.usd' | 'liq.wd.usd' | 'liq.net.usd' | 'liq.events';

/**
 * Server-computed yield at every scope (protocol, pool, asset). Display only: nothing here is
 * summed, diluted or compounded client-side. `null` = unknown, never 0; a measured 0 is 0.
 */
export interface YieldRates {
  /** Swap-fee APR, simple, annualized over the trailing window. */
  feeApr: number | null;
  /** Hook APR, already diluted by the invested share. null = no hook in the window OR hooked and still
   *  measuring. Non-zero with `hooked` false = a hook cleared inside the window (its in-window part). */
  strategyApr: number | null;
  /** Coverage-toll APR. MEMO: restores coverage, not in `apr`. */
  tollApr: number | null;
  /** `feeApr + strategyApr`; null when a hooked leg's hook part is unmeasured, even if `feeApr` exists. */
  apr: number | null;
  /**
   * Compounded `apr` over the effective window. null when `apr` is above 100% (compounding is
   * meaningless) or the window is under 24h, even though `apr` is set: read `apr` then.
   */
  apy: number | null;
  /** Latest LP claim in USD, valued at the same mark as `tvlUsd`. Compare with `tvlUsd` for NAV. */
  liabilitiesUsd: number | null;
  /** Window-average LP claim in USD: the base the rates are over, so the weight when blending rates. */
  rateBaseUsd: number | null;
  /** Any leg under this scope is hooked NOW (latest chain read). false with a non-zero `strategyApr` =
   *  a hook cleared inside the window; false with null or 0 = "No hook". null = the hook read failed
   *  (or an older back's roster stub): unknown, never "No hook". */
  hooked: boolean | null;
  /** How `apy` compounds: `measured` = the span's return, `forwardDaily` = the forward APR daily
   *  (a span under a day, or a venue spot hook rate in this scope). null when `apy` is. Absent on an
   *  older back. */
  apyBasis?: 'measured' | 'forwardDaily' | null;
}

/** A leg with no known `apr`, named in its rollup (`pool/asset` at protocol scope). */
export interface AprMissing {
  asset: string;
  /** `read_failed`, `venue_unsupported` or `unsampled`. */
  reason: string;
}

/** Pool and protocol rollups: how much of the scope `apr` covers. Absent on an older back. */
export interface AprCoverage {
  aprKnownLegs?: number;
  aprTotalLegs?: number;
  /** `apr` blended over the known legs only; null when none is known. */
  aprPartial?: number | null;
  missing?: AprMissing[];
}

/** Minimum shape required to display yield without fabricating totals. */
export interface AprLegs extends YieldRates {
  stale: boolean;
}

/** Asset-scope yield extras. */
export interface AssetYield {
  /** The hook's non-diluted venue supply rate; null if unhooked or unmeasured. */
  venueApr: number | null;
  /** Window the fee rate covers; shorter than requested for a young pool. */
  windowMs: number | null;
  /** Span the hook rate was measured over; can be far shorter than `windowMs` after a rollout. */
  hookWindowMs: number | null;
  /** Realized hook yield in USD over the window (interval-start marks, gross of venue). 0 for an
   *  unhooked leg, null when a hooked leg has no usable interval. Absent on an older back. */
  hookYieldUsd?: number | null;
  /** Some interval was skipped (gap, no mark): `hookYieldUsd` understates. */
  hookYieldPartial?: boolean;
  /** Why the hook rate is unknown on a hooked leg (`read_failed`, `venue_unsupported`, `unsampled`). */
  hookRateReason?: string | null;
  /** Where the hook rate came from: `realized` (NAV history) or `venue_spot` (live forward rate). */
  hookRateSource?: 'realized' | 'venue_spot' | null;
  /** The base the fee/toll rates annualize over: `window`, or `floor24h` for a leg under a day old. */
  feeBasis?: 'window' | 'floor24h' | null;
  /** Why `apr` is unknown (`null` when known). */
  aprReason?: string | null;
}

/** A yield-hook leg's on-chain buffer curve. Amounts in token units, rates in bps. */
export interface HookCurve {
  /** Reserves at or below which the whole leg stays liquid (target 100%). */
  tMin: number;
  /** Reserves where the liquid-share target equals `l0Bps`. */
  t0: number;
  l0Bps: number;
  lMinBps: number;
  /** Band half-width: invest while liquid > L(1+w), pull while liquid < L(1-w). */
  wBps: number;
  /** Invested-book cap; null when uncapped. */
  maxDeployed: number | null;
}

export interface AssetProtocolMetrics extends AprLegs, AssetYield {
  symbol: string;
  token: string | null;
  /** @deprecated Not served by `/v1/summary`; a front-side roster stub only. */
  strategyId?: string;
  /** The back's risk tier: `stable` legs run near-empty by design. Absent on an older back. */
  tier?: 'stable' | 'other';
  tvlUsd: number | null;
  volumeUsd: number | null;
  swapCount: number | null;
  coverage: number | null;
  /** @deprecated Not served by `/v1/summary`. */
  skew?: number | null;
  utilization: number | null;
  deployedRatio: number | null;
  deployedUsd?: number | null;
  feeAvgBps: number | null;
  lpFeesUsd: number | null;
  protoFeesUsd: number | null;
  /** Coverage toll, LP revenue outside `lpFeesUsd`. Absent from a back that predates it. */
  tollUsd?: number | null;
  oracleAgeSec: number | null;
  /** Hook buffer curve; null when unhooked or unread. Absent from a back that predates it. */
  hookCurve?: HookCurve | null;
}

/** One directed routing pair: pool-in symbol to pool-out symbol. An unpriced swap is counted, its
 *  volume is null. */
export interface RoutePair {
  in: string;
  out: string;
  volumeUsd: number | null;
  swaps: number;
  unpricedSwaps: number;
  lpFeesUsd: number | null;
  protoFeesUsd: number | null;
  tollUsd: number | null;
}

/** Markout at one horizon, bp, LP view (+ = LP gained). `n` = swaps with a value, `eligible` = the
 *  scope's swaps, so a thin horizon reads as thin. */
export interface MarkoutHorizon {
  p50: number | null;
  vw: number | null;
  p05: number | null;
  /** Adverse selection, USD (markout drift). */
  asUsd: number | null;
  /** @deprecated Same value as `asUsd`. */
  driftUsd: number | null;
  n: number;
  eligible: number;
  /** The single worst swap; null when its read failed. Absent when the horizon has no sample. */
  min?: { bps: number; tx: string } | null;
  /** The measured window after the fill, ms `[lo, hi]`, and why (block-time resolution, tick cadence). */
  windowMs: [number, number];
  reason: string;
}

/** A scope's markout. Horizons are keyed `h<seconds>` (`h0` = the lag itself). */
export type RiskMarkout = {
  swaps: number;
  unmeasured: number;
  /** |ref(t0) - mark(t0)| / ref, bp. */
  lagBps: { p50: number | null; vw: number | null };
  /** `drift` is deprecated, the same value as `as`. */
  pnlUsd: { lag: number | null; as: number | null; drift: number | null };
  /** `markoutLead` only: per asset, the lead source that served it. */
  refs?: Record<string, unknown>[];
} & { [h: `h${number}`]: MarkoutHorizon };

type ByTier<T> = { stable: T; other: T };

/** One mark-lag horizon of `markLagLead.assets[i]`. */
export interface MarkLagHorizon {
  n: number;
  p50Ms: number | null;
  p95Ms: number | null;
  reverted: number;
  pending: number;
  pendingMaxAgeMs: number | null;
}

/** `/v1/summary` `pools[i].risk` and `riskTotal`. The block is null when its read missed. */
export interface RiskSummary {
  coverage: number | null;
  minLegCoverage: number | null;
  legsBelowPar: number;
  legs: number;
  deployedRatio: number | null;
  deployedUsd: number | null;
  tvlUsd: number | null;
  /** Marked legs per tier: the denominator of `legsBelowParByTier`. */
  legsByTier: ByTier<number>;
  legsBelowParByTier: ByTier<number>;
  minLegCoverageByTier: ByTier<number | null>;
  /** Mean worst-leg gap under par per tier, bp; null = no leg of that tier. */
  worstShortfallBps: ByTier<number | null>;
  absSkewBps: { lw: number | null; median: number | null } | null;
  oracleAgeSec: { p50: number | null; p95: number | null; max: number | null } | null;
  /** Null when the window has no markout. */
  markout: RiskMarkout | null;
  /** The same against the lead venue; null without a lead read. */
  markoutLead: RiskMarkout | null;
  /** `riskTotal` only. */
  markLagLead?: {
    definition: string;
    assets: { feed: string; src: string | null; h1: MarkLagHorizon; h24: MarkLagHorizon }[];
  } | null;
  /** `riskTotal` only. */
  windowMs?: number;
  /** `riskTotal` only. */
  asOf?: number;
}

export interface PoolProtocolMetrics extends AprLegs, AprCoverage {
  tag: string;
  address: string;
  label?: string;
  tvlUsd: number | null;
  volumeUsd: number | null;
  swapCount: number | null;
  /** @deprecated Not served: the front aggregates coverage from `assets` (or `risk.coverage`). */
  coverageAvg?: number | null;
  /** @deprecated Not served by `/v1/summary`. */
  skew?: number | null;
  /** @deprecated Not served by `/v1/summary`. */
  utilization?: number | null;
  deployedRatio: number | null;
  deployedUsd?: number | null;
  lpFeesUsd: number | null;
  protoFeesUsd: number | null;
  /** Coverage toll, LP revenue outside `lpFeesUsd`. Absent from a back that predates it. */
  tollUsd?: number | null;
  /**
   * `lpFeesUsd + protoFeesUsd`: the gross swap fee. `revenueUsd` is the protocol share of it, and
   * `protocolSharePct = revenueUsd / feesUsd`. Optional so a back that predates the split still
   * type-checks; the front derives both from lp/proto when absent.
   */
  feesUsd?: number | null;
  revenueUsd?: number | null;
  protocolSharePct?: number | null;
  /** Retired generations are `superseded` and read-only. Absent on an older back. */
  status?: string;
  generation?: string | null;
  readOnly?: boolean;
  /** Every scoped leg (the pool's own routing). Empty in `previous`. */
  routes?: RoutePair[];
  /** Hop 0 only: the protocol's routing, one row per user route. Empty in `previous`. */
  routesOrigin?: RoutePair[];
  /** Absent in `previous`; null when the risk read missed. */
  risk?: RiskSummary | null;
  assets: AssetProtocolMetrics[];
}

export interface ProtocolKpis extends YieldRates, AprCoverage {
  tvlUsd: number | null;
  volumeUsd: number | null;
  swapCount: number | null;
  lpFeesUsd: number | null;
  protoFeesUsd: number | null;
  /** Coverage toll, LP revenue outside `lpFeesUsd`. Absent from a back that predates it. */
  tollUsd?: number | null;
  /** See `PoolProtocolMetrics.feesUsd`. Absent from a back that predates the split. */
  feesUsd?: number | null;
  revenueUsd?: number | null;
  protocolSharePct?: number | null;
  /** Unix ms: end of the last minute the swap rollups have drained and committed. Swap-derived
   *  figures (`volumeUsd`, fees, `swapCount`) are complete up to it; `asOf` is only the build
   *  time. Null until the indexer's first commit; absent from a back that predates it. */
  swapsClosedThroughMs?: number | null;
  /** @deprecated Not served: aggregate coverage from the legs (or `riskTotal.coverage`). */
  coverageAvg?: number | null;
  /** @deprecated Not served by `/v1/summary`. */
  utilization?: number | null;
  deployedRatio: number | null;
  deployedUsd?: number | null;
}

export interface ProtocolMetricsSummary {
  chainId: number;
  /** The preset label of `windowMs`; null for a free-form window. */
  window: MetricsWindow | null;
  /** The window every rate and flow in this response covers (default 7d, same as `/pools/metrics`). */
  windowMs: number;
  /** Earliest indexed state of any leg (epoch ms): where an `all` range starts. Null/absent when unknown. */
  inceptionMs?: number | null;
  asOf: number;
  source: MetricsSource;
  stale: boolean;
  /** Age of the stale cache any input came from; null when every input is fresh. Absent on an older back. */
  staleAgeMs?: number | null;
  protocol: ProtocolKpis;
  pools: PoolProtocolMetrics[];
  /** Protocol-wide risk block; null when the risk read missed. Absent on an older back. */
  riskTotal?: RiskSummary | null;
  /** The same figures over the equal window that ended one window ago (`asOf` = its end), for
   *  deltas. Null when the store could not answer it. No `hookCurve`, no `oracleAgeSec`. */
  previous?: {
    windowMs: number;
    asOf: number;
    source: MetricsSource;
    protocol: ProtocolKpis;
    pools: PoolProtocolMetrics[];
  } | null;
}

export interface TimeseriesPoint {
  t: number;
  v: number | null;
  /** `hook.yield.usd`: a hooked leg in the bucket had a skipped or unmeasured interval, so
   *  `v` understates (or is a gap). Never a 0. Swap-derived metrics (volume, fees, swap count,
   *  spread): the bucket ends after the summary's `swapsClosedThroughMs`, so it is still open. */
  partial?: boolean;
}

export interface ProtocolMetricsTimeseries {
  metric: ProtocolTimeseriesMetric;
  pool: string | null;
  asset: string | null;
  grain: MetricsGrain;
  from: number;
  to: number;
  source: MetricsSource;
  points: TimeseriesPoint[];
}

/** One minute-bucketed deposit/withdraw aggregate (from dex_liquidity_1m). */
export interface LiquidityFlowBucket {
  t: number;
  pool: string;
  poolTag: string;
  side: 'deposit' | 'withdraw';
  symbol: string | null;
  eventCount: number;
  amount: number | null;
  lpAmount: number | null;
  amountUsd: number | null;
}

/** GET /v1/liquidity: LP deposit/withdraw flow, newest first.
 *  Aggregate (per-minute) not per-wallet: `dex_liquidity` keeps `sender` for tx-level
 *  drill-down, but a per-address feed is an unbuilt product decision, not a shape gap. */
export interface ProtocolLiquidityHistory {
  chainId: number;
  pool: string | null;
  asset: string | null;
  side: 'deposit' | 'withdraw' | null;
  from: number;
  to: number;
  source: MetricsSource;
  buckets: LiquidityFlowBucket[];
}

/** `Asset.flags`, decoded by the back one name per bit under the pool's layout. */
export interface LegFlags {
  raw: number;
  /** The layout's whole halt mask: raised by the guardian, the owner or the pool's seat. */
  halted: boolean;
  /** v1's anchor-halt bit; null on v10/v14, where the layout has none. */
  anchorHalt: boolean | null;
  knee: boolean;
  swaps: boolean;
  /** `SWAP_GATED`: `swap` refuses a perm-less caller. */
  swapGated: boolean;
  coop: boolean;
  liabilitySwaps: boolean;
  flash: boolean;
  exotic: boolean;
  depositGated: boolean;
  pegged: boolean;
  /** The leg prices same-family pairs off `getClassRisk` rows. */
  classRows: boolean;
}

/** One `getClassRisk` row, keyed by counterparty family in `LegRiskParams.classRows`. */
export interface ClassRiskRow {
  pack: number;
  kappaCovBps: number;
  /** null where the layout's row carries no band. */
  refBandBps: number | null;
  minFeePbps: number;
}

type GateState = 'ok' | 'paused' | 'stale' | 'dead' | 'uncertain' | 'unreadable';

/** One leg's live risk parameters, in display units (bps, whole tokens). Null = not read. */
export interface LegRiskParams {
  token: string;
  /** The anchor leg's symbol (its address when unlisted); null on the base leg. */
  anchor: string | null;
  curve: {
    id: number;
    preset: string | null;
    segments: number | null;
    dispRefBps: number | null;
    wall: boolean | null;
    /** The curve's raw storage words (hex); null when unread. */
    words: string[] | null;
  };
  minFeeBps: number;
  minDispBps: number;
  vegaBps: number;
  /** Negative-side coverage slope (v1: the class row's `kappaCovBps`). */
  kappaBps: number;
  /** Packed coverage and knee words, and their decode; null on a v1 layout. */
  covBits: number | null;
  kneeBits: number | null;
  covMinBps: number | null;
  covTargetBps: number | null;
  covFlatBps: number | null;
  covMaxBps: number | null;
  kappaPosBps: number | null;
  kneeCovBps: number | null;
  kappaKneeBps: number | null;
  /** Keeper push trigger from the density fit; null without a fresh fit row. */
  fitThetaBps: number | null;
  /** Whole base tokens; null = uncapped. */
  depositCap: number | null;
  /** 0 = off. */
  maxLiabWeightBps: number;
  minLiquidity: number;
  /** `minLiquidity` in native raw units, hex: the wire pricer's input. */
  minLiquidityRaw: string;
  flags: LegFlags;
  /** The leg's own class family; null when the class rows did not read. */
  family: number | null;
  /** Live `getClassRisk` rows by counterparty family (0 = default), zero rows omitted. Null = unread. */
  classRows: Record<string, ClassRiskRow> | null;
  /** The leg is hooked now; null when the hook read failed. */
  hooked: boolean | null;
  oracle: {
    /** The leg's feed off the deployment record (a MITCH id padded to 32 bytes); null when the record names none. */
    feedId: string | null;
    primary: string | null;
    /** Global lane index the leg's mark is addressed by; null before layout v5. */
    lane: number | null;
    mode: 'external' | 'internal';
    quoteUnit: 'anchor' | 'unitOfAccount';
    /** Band vs the lane's R tier, bits 0..11 of `Asset.refBandBps`; null on a layout without one (v14). */
    refBandBps: number | null;
    /** Bits 12..15: peg test at `depegCode·250` bps vs 1.0; 0 = off. */
    depegCode: number;
    gate: GateState;
    halted: boolean | null;
    ttlSecs: number | null;
    maxDevBps: number | null;
    sigmaFloorBps: number | null;
  } | null;
  hook: {
    target: string;
    preOutflow: boolean;
    /** `YieldHookLib.Curve`: target liquid share L(R), band L·(1±w); tMin, t0, maxDeployed in token base units. */
    curve: {
      tMin: string;
      t0: string;
      l0Bps: number;
      lMinBps: number;
      wBps: number;
      maxDeployed: string;
    } | null;
    /** Seconds the booked yield may age before a keeper `sync`; risk-steward set, on chain. */
    maxCacheAge: number | null;
    /** Unix seconds of the last `sync`. */
    lastSync: number | null;
    /** Where the hook supplies to; `supplyApr` is a decimal ratio read off the venue. */
    venue: {
      kind: 'aaveV3' | 'erc4626';
      name: string;
      market: string;
      position: string;
      supplyApr: number | null;
    } | null;
    /** The leg's book in token units: `liquid` = reserves - invested. `idle` says why nothing is invested. */
    book: {
      reserves: number;
      deployed: number;
      liquid: number;
      /** Shares of `reserves`; null when it is 0. */
      deployedRatio: number | null;
      liquidRatio: number | null;
      /** Venue NAV of the position. */
      nav: number | null;
      /** Reserves under this invest nothing: the curve holds the leg fully liquid. */
      tMin: number | null;
      /** Invested-book cap; null when uncapped or unread (see `uncapped`). */
      maxDeployed: number | null;
      /** null = the curve did not read. */
      uncapped: boolean | null;
      idle: 'belowTMin' | 'capZero' | null;
    } | null;
    /** Merkl rewards accrued to the hook; `null` = Merkl did not answer, `[]` = none. */
    rewards: HookReward[] | null;
  } | null;
}

export interface HookReward {
  token: string;
  symbol: string | null;
  decimals: number;
  /** Not yet claimed, in token units; `claimable` is what a claim can take now, `pending` is still in Merkl's dispute period. */
  unclaimed: number;
  claimable: number;
  pending: number;
}

/** GET /v1/pools/{tag}/params: one pool read at one block. */
export interface PoolRiskParams {
  chainId: number;
  block: number;
  asOf: number;
  /** Age of the cached read the route served (`ageMs` precise); absent on the bulk route. */
  ageSecs?: number;
  ageMs?: number;
  /** The read lags the chain tail. */
  behind?: boolean;
  /** Present only once the cached read is past its TTL. */
  staleSecs?: number;
  /** The density fit behind `fitThetaBps`; null without one. */
  fit: { ageS: number; maxAgeS: number; stale: boolean } | null;
  pool: {
    tag: string;
    address: string;
    /** `Pool.storageVersion()`; null when unread. */
    storageVersion: number | null;
    base: string | null;
    legs: number;
    /** Legs whose getAsset read back; the rest did not decode. */
    listed: number;
    protoSharePct: number | null;
    flowCooldownSecs: number | null;
    /** `Pool.poolSolvencyWad()` exit toll, WAD decimal string; null when unread. */
    exitTollWad: string | null;
    lastGoodC: number | null;
    /** Whole base tokens when every leg shares one cap (`depositCapUniform`); null = uncapped. */
    depositCap: number | null;
    depositCapUniform: boolean;
    /** Null = legs differ; 0 = off. */
    maxLiabWeightBps: number | null;
    halted: number;
    /** v14 pool kill bits (`ColdAdmin.poolHalt`); null before v14. */
    poolHalt: { raw: number; flashKill: boolean; coopKill: boolean; redirect: boolean } | null;
    swapsOff: number;
    /** Legs `swap` refuses to a perm-less caller (halt, swaps off or `SWAP_GATED`). */
    closed: number;
    swapGated: number;
    flashOn: number;
    depositGated: number;
    feedGated: number;
  };
  /** Null = the leg's getAsset did not read. */
  legs: Record<string, LegRiskParams | null>;
}
