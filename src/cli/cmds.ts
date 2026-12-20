import { MAX_SLIPPAGE_BPS, floorFromPreview, lossBps, slippageBps } from '../pool/slippage.js';
import * as P from '../protocol.js';
// `btr` command bodies. Imported lazily per command by btr.ts so startup stays flat.
// Read-only except `swap` / `lp`, which only BUILD unsigned call JSON: no key, no signing, no send.
import { type RegistryOpts, fetchRoster } from '../venues/live.js';
import { type Rec, livePools, rate, rpcProvider, windowArg } from './data.js';
import { DASH, bps, covBar, pct, poolTree, secs, table, usd } from './fmt.js';
import type { TreeAsset, TreePool } from './fmt.js';

export interface Args {
  chain: number;
  flags: Map<string, string>;
  pos: string[];
  o: RegistryOpts;
  /** Slippage cap in bps (default the front's); MCP passes its tighter one. */
  cap?: number;
}
/** What every command returns: `data` (CLI `--json`, MCP result) and, for views, the text lines. */
export interface Res {
  data: unknown;
  text?: string[];
}
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const flag = (a: Args, k: string): string | undefined => a.flags.get(k);
const need = (a: Args, k: string): string => {
  const v = flag(a, k);
  if (!v) throw new Error(`--${k} is required`);
  return v;
};
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const addrArg = (a: Args, k: string): string => {
  const v = need(a, k);
  if (!ADDR.test(v)) throw new Error(`--${k} must be a 0x address`);
  return v;
};

// ── pools / metrics ────────────────────────────────────────────────────────────

/** LP position per leg of `pool` for `user`: USD then token notional. Null per leg when unreadable. */
async function positions(
  a: Args,
  pool: string,
  user: string,
  tokens: Record<string, string>,
  syms: string[],
) {
  const [{ getAsset, getLPBalance }, { readLegLpValues }, { formatUnits }] = await Promise.all([
    import('../pool/index.js'),
    import('../pool/lpValue.js'),
    import('../utils/format.js'),
  ]);
  const prov = rpcProvider(a.chain, a.o);
  const list = syms.filter((s) => tokens[s.toUpperCase()]);
  const toks = list.map((s) => tokens[s.toUpperCase()] as `0x${string}`);
  const vals = await readLegLpValues(prov, pool as `0x${string}`, toks);
  const res = new Map<string, { usd: number; tok: string }>();
  await Promise.all(
    list.map(async (s, i) => {
      try {
        const [bal, asset] = await Promise.all([
          getLPBalance(prov, pool as `0x${string}`, user as `0x${string}`, toks[i]),
          getAsset(prov, pool as `0x${string}`, toks[i]),
        ]);
        if (bal <= 0n) return;
        const tok = formatUnits(bal, asset.decimals);
        res.set(s, { usd: vals[i].usdPerLp === null ? 0 : Number(tok) * vals[i].usdPerLp, tok });
      } catch {}
    }),
  );
  return res;
}

export async function pools(a: Args): Promise<Res> {
  const s = (await P.fetchSummary(a.chain, windowArg(flag(a, 'window')), a.o)) as Rec;
  const user = flag(a, 'address');
  if (user && !ADDR.test(user)) throw new Error('--address must be a 0x address');
  let tokens: Record<string, string> = {};
  if (user) tokens = (await (await import('../venues/live.js')).fetchRegistry(a.chain, a.o)).tokens;
  const rows: TreePool[] = [];
  for (const p of livePools(s)) {
    const pos = user
      ? await positions(
          a,
          p.address,
          user,
          tokens,
          (p.assets as Rec[]).map((x) => x.symbol),
        )
      : null;
    const cell = (u: number, t: string) => `${usd(u)} ${t}`;
    let total = 0;
    const assets: TreeAsset[] = (p.assets as Rec[]).map((x) => {
      const h = pos?.get(x.symbol);
      total += h?.usd ?? 0;
      return {
        symbol: x.symbol,
        apy: rate(x),
        coverage: x.coverage ?? null,
        volumeUsd: num(x.volumeUsd),
        tvlUsd: num(x.tvlUsd),
        position: h ? cell(h.usd, `${h.tok} ${x.symbol}`) : DASH,
      };
    });
    const cov = num(p.liabilitiesUsd) > 0 ? num(p.tvlUsd) / num(p.liabilitiesUsd) : null;
    rows.push({
      name: p.label ?? p.tag,
      apy: rate(p),
      coverage: cov,
      volumeUsd: num(p.volumeUsd),
      tvlUsd: num(p.tvlUsd),
      position: pos && total > 0 ? usd(total) : DASH,
      assets,
    });
  }
  return { data: { window: s.window, pools: rows }, text: poolTree(rows) };
}

export async function metrics(a: Args): Promise<Res> {
  const s = (await P.fetchSummary(a.chain, windowArg(flag(a, 'window')), a.o)) as Rec;
  const k = s.protocol as Rec;
  const text = [
    `chain ${s.chainId}  window ${s.window}  TVL ${usd(k.tvlUsd)}  volume ${usd(k.volumeUsd)}  swaps ${num(k.swapCount)}  fees ${usd(k.feesUsd)}  protocol share ${pct(k.protocolSharePct)}`,
  ];
  const rows: string[][] = [];
  const line = (name: string, x: Rec) => [
    name,
    pct(rate(x)),
    pct(x.feeApr),
    pct(x.strategyApr),
    pct(x.tollApr),
    pct(x.venueApr),
    pct(x.investedRatio, 0),
    usd(x.tvlUsd),
    usd(x.volumeUsd),
  ];
  for (const p of livePools(s)) {
    rows.push(line(p.tag, p));
    (p.assets as Rec[]).forEach((x, i, arr) =>
      rows.push(line(`  ${i === arr.length - 1 ? '└─' : '├─'} ${x.symbol}`, x)),
    );
  }
  text.push(
    ...table(
      [
        'POOL / ASSET',
        'APY',
        'FEE APR',
        'HOOK APR',
        'TOLL APR',
        'VENUE',
        'DELEGATED',
        'TVL',
        'VOLUME',
      ],
      rows,
    ),
  );
  return { data: s, text };
}

// ── risk ───────────────────────────────────────────────────────────────────────

const quantile = (xs: number[], q: number): number => {
  if (!xs.length) return 0;
  const s = [...xs].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};

/** Risk tiles (risk-panel-1119) from one `/v1/summary` leg list, as of now. */
export function riskTiles(legs: Rec[]) {
  const liab = legs.reduce((t, l) => t + num(l.liabilitiesUsd), 0);
  const tvl = legs.reduce((t, l) => t + num(l.tvlUsd), 0);
  const covs = legs.filter((l) => l.coverage != null).map((l) => num(l.coverage));
  const worst = covs.length ? Math.min(...covs) : 1;
  const lw = (f: (l: Rec) => number) =>
    liab > 0 ? legs.reduce((t, l) => t + num(l.liabilitiesUsd) * f(l), 0) / liab : 0;
  const ages = legs.filter((l) => l.oracleAgeSec != null).map((l) => num(l.oracleAgeSec));
  const skews = legs
    .filter((l) => l.coverage != null)
    .map((l) => Math.abs(num(l.coverage) - 1) * 1e4);
  return {
    coverage: liab > 0 ? tvl / liab : 0,
    worstLegCoverage: worst,
    legsBelowPar: covs.filter((c) => c < 1).length,
    legs: legs.length,
    worstShortfallBps: Math.max(0, 1 - worst) * 1e4,
    absSkewBps: {
      lw: lw((l) => Math.abs(num(l.coverage) - 1) * 1e4),
      median: quantile(skews, 0.5),
    },
    oracleAgeSec: {
      p50: quantile(ages, 0.5),
      p95: quantile(ages, 0.95),
      max: ages.length ? Math.max(...ages) : 0,
    },
    deployedRatio:
      tvl > 0 ? legs.reduce((t, l) => t + num(l.investedRatio) * num(l.tvlUsd), 0) / tvl : 0,
    tvlUsd: tvl,
  };
}

export async function risk(a: Args): Promise<Res> {
  const s = (await P.fetchSummary(a.chain, windowArg(flag(a, 'window')), a.o)) as Rec;
  const all: Rec[] = livePools(s).flatMap((p) =>
    (p.assets as Rec[]).map((x) => ({ ...x, pool: p.tag })),
  );
  const t = riskTiles(all);
  const data = {
    total: t,
    pools: livePools(s).map((p) => ({ pool: p.tag, ...riskTiles(p.assets) })),
    served: s.risk ?? null,
  };
  const tiles: string[][] = [
    ['Coverage', `${t.coverage.toFixed(3)}x`],
    ['Worst-leg coverage', `${t.worstLegCoverage.toFixed(3)}x`],
    ['Legs below par', `${t.legsBelowPar}/${t.legs}`],
    ['Worst-leg shortfall', bps(t.worstShortfallBps)],
    ['Abs skew (liab-weighted)', `${bps(t.absSkewBps.lw)}  median ${bps(t.absSkewBps.median)}`],
    [
      'Oracle age (median)',
      `${secs(t.oracleAgeSec.p50)}  p95 ${secs(t.oracleAgeSec.p95)}  max ${secs(t.oracleAgeSec.max)}`,
    ],
    ['Delegated', pct(t.deployedRatio)],
    ['TVL', usd(t.tvlUsd)],
  ];
  const m = (s.risk ?? s.riskTotal)?.markout; // served by newer backs only
  if (m)
    tiles.splice(
      6,
      0,
      ['Oracle lag at fill (vw)', bps(m.lagBps?.vw)],
      ['Markout 60s (median / p05)', `${bps(m.h60?.p50)} / ${bps(m.h60?.p05)}`],
    );
  const text = [...table(['RISK', 'NOW'], tiles), ''];
  const rows = all.map((x) => [
    `${x.pool}/${x.symbol}`,
    covBar(x.coverage),
    bps(Math.abs(num(x.coverage) - 1) * 1e4),
    secs(x.oracleAgeSec),
    pct(x.investedRatio, 0),
    usd(x.tvlUsd),
  ]);
  text.push(...table(['LEG', 'COVERAGE', 'SKEW', 'ORACLE AGE', 'DELEGATED', 'TVL'], rows));
  return { data, text };
}

// ── flow ───────────────────────────────────────────────────────────────────────

const WINDOW_MS: Record<string, number> = { '24h': 864e5, '7d': 7 * 864e5, '30d': 30 * 864e5 };

export async function flow(a: Args): Promise<Res> {
  const w = windowArg(flag(a, 'window'));
  // The liquidity route takes from/to (ms), not window: convert so the span matches the header.
  const to = Date.now();
  const from = to - WINDOW_MS[w];
  const j = (await P.fetchLiquidity(
    a.chain,
    { from: String(from), to: String(to) },
    a.o,
  )) as unknown as Rec;
  const buckets = (j.buckets ?? []) as Rec[];
  const agg = new Map<string, { dep: number; wd: number; n: number }>();
  for (const b of buckets) {
    const k = `${b.poolTag}/${b.symbol}`;
    const r = agg.get(k) ?? { dep: 0, wd: 0, n: 0 };
    if (b.side === 'deposit') r.dep += num(b.amountUsd);
    else r.wd += num(b.amountUsd);
    r.n += num(b.eventCount);
    agg.set(k, r);
  }
  const rows = [...agg]
    .filter(([, r]) => r.n > 0)
    .sort((x, y) => y[1].dep + y[1].wd - (x[1].dep + x[1].wd))
    .map(([k, r]) => [k, usd(r.dep), usd(r.wd), usd(r.dep - r.wd), String(r.n)]);
  const sum = (f: (r: { dep: number; wd: number }) => number) =>
    [...agg.values()].reduce((t, r) => t + f(r), 0);
  rows.push([
    'TOTAL',
    usd(sum((r) => r.dep)),
    usd(sum((r) => r.wd)),
    usd(sum((r) => r.dep - r.wd)),
    String([...agg.values()].reduce((t, r) => t + r.n, 0)),
  ]);
  return {
    data: j,
    text: [
      `liquidity flow ${w}`,
      ...table(['POOL / ASSET', 'DEPOSITS', 'WITHDRAWALS', 'NET', 'EVENTS'], rows),
    ],
  };
}

// ── keepers ────────────────────────────────────────────────────────────────────

export async function keepers(a: Args): Promise<Res> {
  const [r, h, s] = await Promise.all([
    fetchRoster(a.chain, a.o) as Promise<Rec>,
    (P.fetchHealth(a.chain, undefined, a.o) as Promise<Rec>).catch((e: Error) => ({
      status: `unreadable (${e.message})`,
    })),
    (P.fetchSummary(a.chain, '24h', a.o) as Promise<Rec>).catch(() => null),
  ]);
  const ages = s
    ? livePools(s).flatMap((p) => (p.assets as Rec[]).map((x) => num(x.oracleAgeSec)))
    : [];
  const text = [
    `chain ${r.chainId}  health ${h.status}${r.degraded ? '  roster degraded' : ''}${ages.length ? `  oracle age max ${secs(Math.max(...ages))}` : ''}`,
  ];
  const rows = (r.safes as Rec[]).map((x) => [
    x.role,
    `${x.threshold}/${(x.owners as string[]).length}`,
    x.drift ? 'DRIFT' : 'ok',
    x.address,
  ]);
  text.push(...table(['ROLE', 'QUORUM', 'STATE', 'ADDRESS'], rows));
  if (r.refuel) text.push(`refuel ${JSON.stringify(r.refuel)}`);
  return { data: { roster: r, health: h }, text };
}

// ── quote / swap build ─────────────────────────────────────────────────────────

const hex = (v: bigint) => `0x${v.toString(16)}`;

/** Resolve symbol -> address and decimals from the live registry + chain (no baked values). */
async function resolve(a: Args, sym: string, poolHint?: string) {
  const reg = await (await import('../venues/live.js')).fetchRegistry(a.chain, a.o);
  const address = reg.tokens[sym.toUpperCase()];
  if (!address) throw new Error(`unknown token ${sym}`);
  const pool = reg.pools.find(
    (p) =>
      (poolHint ? p.tag === poolHint : true) &&
      p.symbols.map((x) => x.toUpperCase()).includes(sym.toUpperCase()),
  );
  if (!pool) throw new Error(`no live pool${poolHint ? ` ${poolHint}` : ''} lists ${sym}`);
  const { getAsset } = await import('../pool/index.js');
  const { decimals } = await getAsset(rpcProvider(a.chain, a.o), pool.address, address);
  return { reg, address, decimals, pool };
}

function slipArg(a: Args): number {
  return slippageBps(flag(a, 'slippage-bps'), a.cap);
}

/** Positive raw integer, else a usage error (BigInt alone throws a bare SyntaxError). */
function rawArg(v: string, name: string): bigint {
  if (!/^\d+$/.test(v.trim()) || !(BigInt(v.trim()) > 0n))
    throw new Error(`${name} must be a positive raw integer`);
  return BigInt(v.trim());
}

async function route(a: Args) {
  const [si, so, amt] = a.pos;
  if (!si || !so || !amt)
    throw new Error('usage: btr quote <IN> <OUT> <amount> [--slippage-bps 50]');
  const bp = slipArg(a);
  const [{ parseUnits }, { chainRoute }] = await Promise.all([
    import('../utils/format.js'),
    import('../chain/quote.js'),
  ]);
  const tin = await resolve(a, si);
  const tout = await resolve(a, so);
  const amountIn = parseUnits(amt, tin.decimals);
  if (!(amountIn > 0n)) throw new Error('amount must be positive');
  const r = await chainRoute({
    chain_id: a.chain,
    token_in: tin.address,
    token_out: tout.address,
    amount_in: hex(amountIn),
    slippage: { mode: 'relative', pbps: Math.round(bp * 100) },
  });
  return { r, tin, tout, amountIn, si: si.toUpperCase(), so: so.toUpperCase() };
}

export async function quote(a: Args): Promise<Res> {
  const { r, tin, tout, amountIn, si, so } = await route(a);
  if (!r.best)
    throw new Error(
      `no route ${si} -> ${so}${r.refused.length ? ` (refused: ${r.refused.map((x) => x.name).join(',')})` : ''}`,
    );
  const f = r.best.floors[0];
  const { formatUnits } = await import('../utils/format.js');
  const view = {
    in: `${formatUnits(amountIn, tin.decimals)} ${si}`,
    out: `${formatUnits(BigInt(f.amount_out), tout.decimals)} ${so}`,
    minOut: `${formatUnits(BigInt(f.min_out), tout.decimals)} ${so}`,
    tolPbps: f.tol_pbps,
    block: r.block.number,
    parts: r.best.parts.map((p) =>
      p.hops.map((h) => `${h.pool}:${h.token_in}>${h.token_out}`).join(' , '),
    ),
    swapGated: r.swap_gated ?? null,
  };
  return {
    data: { ...view, floors: r.best.floors },
    text: Object.entries(view).map(
      ([k, v]) => `${k.padEnd(10)}${Array.isArray(v) ? v.join(' | ') : v}`,
    ),
  };
}

/** Every call carries `from` = `--from`, so a wallet refuses a mismatched signer. */
const fromCalls = <C extends object>(from: string, calls: C[]) =>
  calls.map((c) => ({ from, ...c }));

/** `--recipient` (default `--from`): never the zero address, a pool or a token of the registry. */
function recipientArg(
  a: Args,
  from: string,
  reg: { pools: { address: string }[]; tokens: Record<string, string> },
) {
  const r = flag(a, 'recipient') === undefined ? from : addrArg(a, 'recipient');
  const bad = new Set(
    [
      '0x0000000000000000000000000000000000000000',
      ...reg.pools.map((p) => p.address),
      ...Object.values(reg.tokens),
    ].map((x) => x.toLowerCase()),
  );
  if (bad.has(r.toLowerCase()))
    throw new Error('--recipient must not be the zero address, a pool or a token');
  return r;
}

type Hop = {
  pool: string;
  token_in: string;
  token_out: string;
  amount_in: string;
  amount_out: string;
};
type Floor = { token: string; amount_out: string; tol_pbps: number; min_out: string };
type Tok = { address: string; decimals: number };

/** `/v1/chain/route` best -> exec legs through SDK `planToLegs` (the front's builder): exact wire
 *  units, server floor allocated across parts, entry/exit bound to the requested pair, >2-hop parts
 *  refused. The server is not a trust anchor for its own floor: every hop is re-priced on chain
 *  (`o.quote`, `getSwapQuote`) at the exact input and the floor goes through `floorAgainstChain`
 *  (a low floor is lifted to the tolerance below the chain price, one above it refused). `lossBps` is the encoded Σ floor against the chain
 *  output; above min(bps, cap) refused. No chain quote: refused, never the server value. */
export async function chainLegs(
  best: { parts: { hops: Hop[] }[]; floors: Floor[] },
  o: {
    tin: Tok;
    tout: Tok;
    amountIn: bigint;
    bps: number;
    cap?: number;
    tokenOf: (sym: string) => Tok | undefined;
    poolOf: (tag: string) => string | undefined;
    /** On-chain `getSwapQuote` output of `pool` for `amountIn` of `tokenIn` -> `tokenOut`. */
    quote: (pool: string, tokenIn: string, tokenOut: string, amountIn: bigint) => Promise<bigint>;
  },
) {
  const { planToLegs, floorAgainstChain } = await import('../router/index.js');
  const cap = o.cap ?? MAX_SLIPPAGE_BPS;
  const limit = Math.min(o.bps, cap);
  const f = best.floors[0];
  if (!f || best.floors.length !== 1) throw new Error('route must carry exactly one floor');
  const served = {
    amountOut: BigInt(f.amount_out),
    minOut: BigInt(f.min_out),
    tolPbps: f.tol_pbps,
  };
  // Trust: a pool is official iff the live registry (`poolOf`) names its tag; a compromised
  // registry is out of scope here, and the route's pools are bound to it, not to the server.
  const official = new Set(
    best.parts.flatMap((p) => p.hops.map((h) => o.poolOf(h.pool)?.toLowerCase())),
  );
  const build = (hopsOf: Hop[][], fl: typeof served, chainOut: bigint) => {
    const parts = hopsOf.map((hops) => {
      const legs = hops.map((h) => ({
        poolTag: h.pool,
        poolAddr: o.poolOf(h.pool),
        tokenIn: h.token_in,
        tokenOut: h.token_out,
      }));
      const route = {
        legs,
        tokens: [legs[0]?.tokenIn, ...legs.map((l) => l.tokenOut)],
        hops: legs.length,
      };
      const fills = hops.map((h, k) => ({
        leg: legs[k],
        amountIn: Number(h.amount_in),
        amountOut: Number(h.amount_out),
        units: { amountIn: BigInt(h.amount_in), amountOut: BigInt(h.amount_out) },
      }));
      const amountIn = Number(hops[0]?.amount_in ?? 0);
      const amountOut = Number(hops.at(-1)?.amount_out ?? 0);
      return {
        route: route as never,
        fraction:
          Number((BigInt(hops[0]?.amount_in ?? 0) * 1_000_000_000_000n) / o.amountIn) / 1e12,
        quote: { route: route as never, amountIn, amountOut, fills },
      };
    });
    const legs = planToLegs(
      { amountIn: 0, amountOut: 0, parts, isSplit: parts.length > 1 },
      {
        slippageFrac: limit / 10_000,
        tokenOf: o.tokenOf as never,
        isOfficialPool: (a) => official.has(a.toLowerCase()),
        amountInUnits: o.amountIn,
        expectedIn: o.tin.address as `0x${string}`,
        expectedOut: o.tout.address as `0x${string}`,
        serverFloors: { [o.tout.address.toLowerCase()]: fl },
        chainOut: { [o.tout.address.toLowerCase()]: chainOut },
        maxTolPbps: limit * 100,
      },
    );
    if (!legs)
      throw new Error('route refused: parts do not match the requested pair, floor or hop limit');
    return legs;
  };
  // The server's route must be well formed and self-consistent BEFORE any of it reaches an RPC
  // (structure only: the placeholder chain output is the server's own, the result is discarded).
  const servedHops = best.parts.map((p) => p.hops);
  build(servedHops, served, served.amountOut);
  // Re-price every part hop by hop on chain, each hop read at the previous hop's chain output.
  const priced = await Promise.all(
    best.parts.map(async (p) => {
      let amt = BigInt(p.hops[0]?.amount_in ?? 0);
      const hops: Hop[] = [];
      for (const h of p.hops) {
        const pool = o.poolOf(h.pool);
        const ti = o.tokenOf(h.token_in)?.address;
        const to = o.tokenOf(h.token_out)?.address;
        if (!pool || !ti || !to)
          throw new Error('route refused: pool or token not in the registry');
        let out: bigint;
        try {
          out = await o.quote(pool, ti, to, amt);
        } catch {
          throw new Error('route refused: could not re-price on chain');
        }
        if (out <= 0n) throw new Error('route refused: no chain quote for this route');
        hops.push({ ...h, amount_in: String(amt), amount_out: String(out) });
        amt = out;
      }
      return hops;
    }),
  );
  const chainOut = priced.reduce((s, h) => s + BigInt(h.at(-1)?.amount_out ?? 0), 0n);
  const floor = floorAgainstChain(chainOut, served, limit * 100);
  if (!floor)
    throw new Error(`served minimum ${served.minOut} is above the ${chainOut} the chain pays`);
  // A lifted floor is derived from the chain output: split it on the chain's own hop amounts, so a
  // skewed server split cannot make a part revert. An unlifted one keeps the served hops.
  const legs =
    floor === served ? build(servedHops, served, chainOut) : build(priced, floor, chainOut);
  // A part's final leg is the one not followed by its chained hop 2.
  const minOut = legs.reduce((s, l, i) => (legs[i + 1]?.chained ? s : s + l.minOut), 0n);
  const loss = lossBps(chainOut, minOut);
  if (loss > limit) throw new Error(`route loss ${loss} bps above the ${limit} bps limit`);
  return { legs, lossBps: loss };
}

/** Quote -> exec legs for `from`. The server floor is checked by chainRoute; every pool and token the
 *  route names must be in the live registry. */
async function swapLegs(a: Args) {
  const from = addrArg(a, 'from');
  const { fetchRegistry } = await import('../venues/live.js');
  const recipient = recipientArg(a, from, await fetchRegistry(a.chain, a.o));
  const { r, tin, tout, amountIn, si, so } = await route(a);
  if (!r.best) throw new Error(`no route ${si} -> ${so}`);
  const { getSwapQuote } = await import('../pool/index.js');
  // The re-price reads the chain's public quorum, never BTR's relay that authored the floor.
  const { quorumProvider } = await import('../eth/quorum.js');
  const reader = quorumProvider(a.chain, { fetch: a.o.fetch, timeout: a.o.timeoutMs });
  const { legs, lossBps: loss } = await chainLegs(r.best, {
    tin,
    tout,
    amountIn,
    bps: slipArg(a),
    cap: a.cap,
    // Decimals are unread on the exact (wire-units) path; only the address binds.
    tokenOf: (sym) => {
      const address = tin.reg.tokens[sym.toUpperCase()];
      return address ? { address, decimals: 0 } : undefined;
    },
    // Registry trust: `tin.reg` (live registry) is the sole authority for pool/token addresses.
    poolOf: (tag) => tin.reg.pools.find((x) => x.tag === tag)?.address,
    quote: async (pool, tokenIn, tokenOut, amt) =>
      (
        await getSwapQuote(
          reader,
          pool as `0x${string}`,
          tokenIn as `0x${string}`,
          tokenOut as `0x${string}`,
          amt,
        )
      ).amountOut,
  });
  const opts = { recipient: recipient as `0x${string}`, sender: from as `0x${string}` };
  const head = {
    chainId: a.chain,
    from,
    recipient,
    floor: r.best.floors[0],
    lossBps: loss,
    swapGated: r.swap_gated ?? null,
  };
  return { legs, opts, head };
}

/** `btr build-swap`: unsigned approve + swap_qe calls; `recipient` receives the output. */
export async function buildSwap(a: Args): Promise<Res> {
  const { legs, opts, head } = await swapLegs(a);
  const { buildSwapCalls } = await import('../router/index.js');
  return { data: { ...head, calls: fromCalls(head.from, buildSwapCalls(legs, opts)) } };
}

/** `btr build-approve`: only the approvals the swap phase spends (send ahead of `build-swap`). */
export async function buildApprove(a: Args): Promise<Res> {
  const { legs, opts, head } = await swapLegs(a);
  const { buildApprovalCalls } = await import('../router/index.js');
  return { data: { ...head, calls: fromCalls(head.from, buildApprovalCalls(legs, opts)) } };
}

// ── lp build / preview ─────────────────────────────────────────────────────────

const LP_USAGE = '<pool-tag> <SYMBOL> <amount> --from 0x.. [--slippage-bps 50] [--min-out <raw>]';

/** The floor every LP build signs: the on-chain `preview` less `--slippage-bps`, or a `--min-out`
 *  inside the cap (`floorFromPreview`). A preview that cannot be read refuses. */
async function lpFloor(a: Args, preview: () => Promise<bigint>, hint = '') {
  const bp = slipArg(a);
  const m = flag(a, 'min-out');
  const minOut = m === undefined ? undefined : rawArg(m, '--min-out');
  let p: bigint;
  try {
    p = await preview();
  } catch (e) {
    throw new Error(`on-chain preview failed${hint}: ${(e as Error).message}`);
  }
  return { floor: floorFromPreview(p, bp, minOut, a.cap), preview: p, slippageBps: bp };
}

async function lpArgs(a: Args, kind: string) {
  const [tag, sym, amt] = a.pos;
  if (!tag || !sym || !amt) throw new Error(`usage: btr ${kind} ${LP_USAGE}`);
  const from = addrArg(a, 'from');
  slipArg(a);
  const t = await resolve(a, sym, tag);
  const { parseUnits } = await import('../utils/format.js');
  const amount = parseUnits(amt, t.decimals);
  if (!(amount > 0n)) throw new Error('amount must be positive');
  const head = {
    chainId: a.chain,
    from,
    pool: t.pool.tag,
    token: sym.toUpperCase(),
    amountRaw: amount.toString(),
  };
  return { t, amount, from, head };
}

/** `Pool.previewWithdraw(token, lp)`: [token out, aux]. */
async function previewWithdraw(a: Args, pool: string, token: string, lp: bigint) {
  const [{ encodeFn, decodeFn }, { POOL_ABI }] = await Promise.all([
    import('../eth/abi.js'),
    import('../abis/Pool.js'),
  ]);
  const data = encodeFn({ abi: POOL_ABI, functionName: 'previewWithdraw', args: [token, lp] });
  const ret = (await rpcProvider(a.chain, a.o).request({
    method: 'eth_call',
    fresh: true,
    params: [{ to: pool, data }, 'latest'],
  })) as string;
  return decodeFn<[bigint, bigint]>({ abi: POOL_ABI, functionName: 'previewWithdraw', data: ret });
}

/** `btr build-deposit`: [approve, depositMin]; the shares mint to `--from`. */
export async function buildDeposit(a: Args): Promise<Res> {
  const { t, amount, from, head } = await lpArgs(a, 'build-deposit');
  const [{ approveCallData, depositCallData }, { simulateDeposit }] = await Promise.all([
    import('../calldata.js'),
    import('../pool/index.js'),
  ]);
  const pool = t.pool.address;
  const f = await lpFloor(
    a,
    () =>
      simulateDeposit(
        rpcProvider(a.chain, a.o),
        pool as `0x${string}`,
        from as `0x${string}`,
        t.address as `0x${string}`,
        amount,
      ),
    ' (deposit simulates from --from: it needs the balance and the approval mined first)',
  );
  const calls = [
    {
      to: t.address,
      data: approveCallData(pool as `0x${string}`, amount),
      value: 0n,
    },
    { to: pool, data: depositCallData(t.address as `0x${string}`, amount, f.floor), value: 0n },
  ];
  return {
    data: { ...head, ...lpHead(f), kind: 'deposit', calls: fromCalls(from, calls) },
  };
}

const lpHead = (f: { floor: bigint; preview: bigint; slippageBps: number }) => ({
  previewRaw: f.preview.toString(),
  minRaw: f.floor.toString(),
  slippageBps: f.slippageBps,
  lossBps: lossBps(f.preview, f.floor),
});

/** `btr build-withdraw <pool-tag> <SYM> <lp-raw>`: [withdraw] burning `lp-raw` shares of the leg,
 *  floored; pays `--from`. */
export async function buildWithdraw(a: Args): Promise<Res> {
  const [tag, sym, raw] = a.pos;
  if (!tag || !sym || !raw)
    throw new Error(
      'usage: btr build-withdraw <pool-tag> <SYMBOL> <lp-raw> --from 0x.. [--slippage-bps 50] [--min-out <raw>]',
    );
  const from = addrArg(a, 'from');
  slipArg(a);
  const t = await resolve(a, sym, tag);
  const lp = rawArg(raw, 'lp-raw');
  const [{ withdrawCallData }, { sendDeadline }] = await Promise.all([
    import('../calldata.js'),
    import('../pool/index.js'),
  ]);
  const f = await lpFloor(
    a,
    async () => (await previewWithdraw(a, t.pool.address, t.address, lp))[0],
  );
  const data = withdrawCallData(t.address, lp, f.floor, sendDeadline());
  return {
    data: {
      chainId: a.chain,
      from,
      pool: t.pool.tag,
      token: sym.toUpperCase(),
      lpRaw: lp.toString(),
      ...lpHead(f),
      kind: 'withdraw',
      calls: fromCalls(from, [{ to: t.pool.address, data, value: 0n }]),
    },
  };
}

/** `<pool-tag> <FROM> <TO> <lp-raw>`: both legs resolved in the named pool. */
async function debtArgs(a: Args, kind: string) {
  const [tag, sf, st, raw] = a.pos;
  if (!tag || !sf || !st || !raw)
    throw new Error(`usage: btr ${kind} <pool-tag> <FROM> <TO> <lp-raw> --from 0x..`);
  const from = addrArg(a, 'from');
  const tf = await resolve(a, sf, tag);
  const tt = await resolve(a, st, tag);
  if (tf.address.toLowerCase() === tt.address.toLowerCase())
    throw new Error('FROM and TO must differ');
  const lp = rawArg(raw, 'lp-raw');
  return { from, tf, tt, lp, pool: tf.pool.address as `0x${string}` };
}

/** `swapLiability` simulated by eth_call from `from` (floor 1): the TO-leg shares minted now. */
async function simDebtSwap(a: Args, d: Awaited<ReturnType<typeof debtArgs>>): Promise<bigint> {
  const [{ swapLiabilityCallData }, { decodeFn }, { POOL_ABI }, { sendDeadline }] =
    await Promise.all([
      import('../calldata.js'),
      import('../eth/abi.js'),
      import('../abis/Pool.js'),
      import('../pool/index.js'),
    ]);
  const data = swapLiabilityCallData(
    d.tf.address as `0x${string}`,
    d.tt.address as `0x${string}`,
    d.lp,
    1n,
    sendDeadline(),
  );
  const ret = (await rpcProvider(a.chain, a.o).request({
    method: 'eth_call',
    fresh: true,
    params: [{ from: d.from, to: d.pool, data }, 'latest'],
  })) as string;
  return decodeFn<bigint>({ abi: POOL_ABI, functionName: 'swapLiability', data: ret });
}

/** `btr build-debt-swap`: [swapLiability] FROM-leg shares -> TO-leg shares of `--from`, floored. */
export async function buildDebtSwap(a: Args): Promise<Res> {
  slipArg(a);
  const d = await debtArgs(a, 'build-debt-swap');
  const f = await lpFloor(a, () => simDebtSwap(a, d));
  const { buildSwapLiabilityCalls } = await import('../router/index.js');
  const calls = buildSwapLiabilityCalls(d.pool, {
    tokenFrom: d.tf.address as `0x${string}`,
    tokenTo: d.tt.address as `0x${string}`,
    lpAmountIn: d.lp,
    minLpAmountOut: f.floor,
  });
  return {
    data: {
      chainId: a.chain,
      from: d.from,
      pool: d.tf.pool.tag,
      lpRaw: d.lp.toString(),
      ...lpHead(f),
      calls: fromCalls(d.from, calls),
    },
  };
}

/** `btr debt-swap-quote`: the swapLiability simulated by eth_call from `--from` (floor 1): the
 *  TO-leg shares the chain would mint now. Read only. */
export async function debtSwapQuote(a: Args): Promise<Res> {
  const d = await debtArgs(a, 'debt-swap-quote');
  const out = await simDebtSwap(a, d);
  const view = { pool: d.tf.pool.tag, lpInRaw: d.lp.toString(), lpOutRaw: out.toString() };
  return { data: view, text: [`${view.pool}: lp in ${view.lpInRaw} -> lp out ${view.lpOutRaw}`] };
}

/** `btr lp-preview <pool-tag> <SYM> <lp-raw>`: `Pool.previewWithdraw` for those shares (both
 *  return words, unlabelled as in the ABI), read only. */
export async function lpPreview(a: Args): Promise<Res> {
  const [tag, sym, raw] = a.pos;
  if (!tag || !sym || !raw) throw new Error('usage: btr lp-preview <pool-tag> <SYMBOL> <lp-raw>');
  const t = await resolve(a, sym, tag);
  const lp = rawArg(raw, 'lp-raw');
  const [out, second] = await previewWithdraw(a, t.pool.address, t.address, lp);
  const view = {
    pool: t.pool.tag,
    token: sym.toUpperCase(),
    lpRaw: raw,
    outRaw: out.toString(),
    aux: second.toString(),
  };
  return { data: view, text: Object.entries(view).map(([k, v]) => `${k.padEnd(8)}${v}`) };
}

/** `btr depth <IN> <OUT> --amounts 1,10,100`: chain-mode quote at each size (one `/v1/chain/quote`). */
export async function depth(a: Args): Promise<Res> {
  const [si, so] = a.pos;
  if (!si || !so) throw new Error('usage: btr depth <IN> <OUT> --amounts 1,10,100');
  const sizes = need(a, 'amounts').split(',');
  const bp = slipArg(a);
  const [{ parseUnits, formatUnits }, { chainQuote, isRefused }] = await Promise.all([
    import('../utils/format.js'),
    import('../chain/quote.js'),
  ]);
  const tin = await resolve(a, si);
  const tout = await resolve(a, so);
  const r = await chainQuote({
    chain_id: a.chain,
    token_in: tin.address,
    token_out: tout.address,
    amounts_in: sizes.map((x) => hex(parseUnits(x.trim(), tin.decimals))),
    slippage: { mode: 'relative', pbps: Math.round(bp * 100) },
  });
  const rows = r.amounts.map((x, i) =>
    isRefused(x)
      ? [sizes[i], `refused ${x.refused.code ?? x.refused.name}`, DASH, DASH]
      : [
          sizes[i],
          formatUnits(BigInt(x.amount_out), tout.decimals),
          formatUnits(BigInt(x.min_out), tout.decimals),
          String(x.tol_pbps),
        ],
  );
  return {
    data: r,
    text: [
      `${si.toUpperCase()} -> ${so.toUpperCase()}  block ${r.block.number}`,
      ...table([`IN ${si.toUpperCase()}`, `OUT ${so.toUpperCase()}`, 'MIN OUT', 'TOL PBPS'], rows),
    ],
  };
}

// ── v14 chain reads (storageVersion 14): leg flags, swap gates, Swap14 logs ───────────────────

/** `pool` = registry tag or 0x address, with the registry's symbol for each token. */
async function poolArg(a: Args, p: string) {
  const reg = await (await import('../venues/live.js')).fetchRegistry(a.chain, a.o);
  const hit = reg.pools.find((x) => x.tag === p || x.address.toLowerCase() === p.toLowerCase());
  if (!hit && !ADDR.test(p)) throw new Error(`unknown pool ${p}: a registry tag or 0x address`);
  const symOf = new Map(Object.entries(reg.tokens).map(([s, t]) => [t.toLowerCase(), s]));
  return {
    address: (hit?.address ?? p) as `0x${string}`,
    tag: hit?.tag ?? null,
    sym: (t: string) => symOf.get(t.toLowerCase()) ?? t,
    token: (s: string) => {
      if (ADDR.test(s)) return s as `0x${string}`;
      const t = reg.tokens[s.toUpperCase()];
      if (!t) throw new Error(`unknown token ${s}`);
      return t as `0x${string}`;
    },
  };
}

/** One pinned block for a multi-call read (a moving `latest` could straddle a retier). */
const headBlock = async (prov: ReturnType<typeof rpcProvider>) =>
  BigInt((await prov.request({ method: 'eth_blockNumber' })) as string);

/** `btr leg-flags <pool>`: every leg's raw v14 flags word, named (FLAGS_V14), plus the pool-wide
 *  gates and kill bits, at one block. */
export async function legFlags(a: Args): Promise<Res> {
  const [{ readLegMap, legFlagsV14, POOL_HALT_V14 }, { POOL_ABI }, { decodeFn, encodeFn }] =
    await Promise.all([
      import('../pool/index.js'),
      import('../abis/Pool.js'),
      import('../eth/abi.js'),
    ]);
  const p = await poolArg(a, a.pos[0]);
  const prov = rpcProvider(a.chain, a.o);
  const block = await headBlock(prov);
  const at = `0x${block.toString(16)}`;
  const call = async <T>(functionName: string, args: unknown[] = []): Promise<T> =>
    decodeFn<T>({
      abi: POOL_ABI,
      functionName,
      data: (await prov.request({
        method: 'eth_call',
        params: [{ to: p.address, data: encodeFn({ abi: POOL_ABI, functionName, args }) }, at],
      })) as string,
    });
  const legs = await readLegMap(prov, p.address, block);
  const [halt, swapGated, depositGated] = await Promise.all([
    call<bigint>('poolHalt'),
    call<boolean>('swapGated'),
    call<boolean>('depositGated'),
  ]);
  const rows = await Promise.all(
    [...legs.tokenOf].map(async ([id, token]) => {
      const flags = Number(await call<bigint>('getRiskFlags', [token]));
      return { id, token, symbol: p.sym(token), flags, ...legFlagsV14(flags) };
    }),
  );
  rows.sort((x, y) => x.id - y.id);
  const h = Number(halt);
  const kills = {
    flashKill: (h & POOL_HALT_V14.FLASH_KILL) !== 0,
    coopKill: (h & POOL_HALT_V14.COOP_KILL) !== 0,
    redirect: (h & POOL_HALT_V14.REDIRECT) !== 0,
  };
  const on = (b: boolean) => (b ? 'Y' : '.');
  return {
    data: {
      pool: p.address,
      tag: p.tag,
      block: block.toString(),
      storageVersion: 14,
      legEpoch: legs.epoch,
      poolHalt: h,
      ...kills,
      swapGated,
      depositGated,
      legs: rows,
    },
    text: [
      `${p.tag ?? p.address}  block ${block}  legEpoch ${legs.epoch}  poolHalt ${h}${kills.redirect ? ' REDIRECT' : ''}${kills.coopKill ? ' COOP_KILL' : ''}${kills.flashKill ? ' FLASH_KILL' : ''}  swaps ${swapGated ? 'gated' : 'open'}  deposits ${depositGated ? 'gated' : 'open'}`,
      ...table(
        ['ID', 'LEG', 'FLAGS', 'HALT', 'SWAP', 'FLASH', 'COOP', 'GRACE', 'PEG', 'DEPEG'],
        rows.map((r) => [
          String(r.id),
          r.symbol,
          `0x${r.flags.toString(16)}`,
          on(r.halted),
          on(r.swapEnabled),
          on(r.flashEnabled),
          on(r.coopEnabled),
          on(r.staleGrace),
          on(r.pegged),
          String(r.depegCode),
        ]),
      ),
    ],
  };
}

/** `btr swap-gates <pool> <in> <out> [--caller 0x..]`: whether a public swap passes the v14 gates. */
export async function swapGates(a: Args): Promise<Res> {
  const { readSwapGates } = await import('../pool/index.js');
  const p = await poolArg(a, a.pos[0]);
  const caller = flag(a, 'caller');
  if (caller !== undefined && !ADDR.test(caller)) throw new Error('--caller must be a 0x address');
  const r = await readSwapGates(
    rpcProvider(a.chain, a.o),
    p.address,
    p.token(a.pos[1]),
    p.token(a.pos[2]),
    { caller: caller as `0x${string}` | undefined },
  );
  return {
    data: r,
    text: [
      `${a.pos[1]} -> ${a.pos[2]}  canSwap ${r.canSwap}  (flags 0x${r.flagsIn.toString(16)} / 0x${r.flagsOut.toString(16)}, poolHalt ${r.poolHalt}, swapGated ${r.swapGated}${caller ? `, member ${r.member}` : ''})`,
    ],
  };
}

/** Max blocks one `swaps` call scans, and the span of one `eth_getLogs`. Live tail only (relay
 *  RPC); longer history goes through HyperSync, not this command. */
const SWAPS_MAX_BLOCKS = 1_000n;
const LOGS_SPAN = 100n;

/** `btr swaps <pool> [--blocks N]`: the last N blocks' `Swap14` logs, decoded and leg ids resolved
 *  at the window's end (refused when a retier moved the leg epoch inside the window). */
export async function swaps(a: Args): Promise<Res> {
  const [{ decodeSwap14, readLegMap, resolveSwap14, SWAP14_TOPIC }, { formatUnits }] =
    await Promise.all([import('../pool/index.js'), import('../utils/format.js')]);
  const p = await poolArg(a, a.pos[0]);
  const n = BigInt(flag(a, 'blocks') ?? '100');
  if (n <= 0n || n > SWAPS_MAX_BLOCKS)
    throw new Error(`--blocks must be in 1..${SWAPS_MAX_BLOCKS}`);
  const prov = rpcProvider(a.chain, a.o);
  const to = await headBlock(prov);
  const from = to - n + 1n;
  const [start, end] = await Promise.all([
    readLegMap(prov, p.address, from),
    readLegMap(prov, p.address, to),
  ]);
  if (start.epoch !== end.epoch)
    throw new Error(
      `legEpoch moved ${start.epoch} -> ${end.epoch} in the window; use fewer --blocks`,
    );
  type Log = {
    topics: `0x${string}`[];
    data: `0x${string}`;
    blockNumber: string;
    transactionHash: string;
    logIndex: string;
  };
  const logs: Log[] = [];
  for (let lo = from; lo <= to; lo += LOGS_SPAN) {
    const hi = lo + LOGS_SPAN - 1n < to ? lo + LOGS_SPAN - 1n : to;
    logs.push(
      ...((await prov.request({
        method: 'eth_getLogs',
        params: [
          {
            address: p.address,
            topics: [SWAP14_TOPIC],
            fromBlock: `0x${lo.toString(16)}`,
            toBlock: `0x${hi.toString(16)}`,
          },
        ],
      })) as Log[]),
    );
  }
  const dec = new Map<string, number>();
  const decimalsOf = async (t: `0x${string}`) => {
    const k = t.toLowerCase();
    if (!dec.has(k)) {
      const { getAsset } = await import('../pool/index.js');
      dec.set(k, (await getAsset(prov, p.address, t)).decimals);
    }
    return dec.get(k) as number;
  };
  const rows = [];
  for (const l of logs) {
    const s = resolveSwap14(decodeSwap14(l), end);
    rows.push({
      block: Number(l.blockNumber),
      tx: l.transactionHash,
      logIndex: Number(l.logIndex),
      symbolIn: p.sym(s.tokenIn),
      symbolOut: p.sym(s.tokenOut),
      amountInFmt: formatUnits(s.amountIn, await decimalsOf(s.tokenIn)),
      amountOutFmt: formatUnits(s.amountOut, await decimalsOf(s.tokenOut)),
      ...s,
    });
  }
  return {
    data: {
      pool: p.address,
      fromBlock: from.toString(),
      toBlock: to.toString(),
      legEpoch: end.epoch,
      swaps: rows,
    },
    text: [
      `${p.tag ?? p.address}  blocks ${from}..${to}  ${rows.length} Swap14`,
      ...table(
        ['BLOCK', 'IN', 'OUT', 'SPREAD PBPS', 'TX'],
        rows.map((r) => [
          String(r.block),
          `${r.amountInFmt} ${r.symbolIn}`,
          `${r.amountOutFmt} ${r.symbolOut}`,
          String(r.spreadPbps),
          r.tx,
        ]),
      ),
    ],
  };
}

/** `btr abi <name>`: a name the lock pins on this chain is the bundled, hash-checked ABI of the
 *  pinned generation (the live v14 surface, even while the back still serves an older one); any
 *  other name is the back's `/v1/abis/{name}`. */
export async function abi(a: Args): Promise<Res> {
  const name = a.pos[0];
  const lock = (await import('../../abis.lock.json', { with: { type: 'json' } })).default as {
    chains: Record<string, { generation: string; pins: Record<string, string> }>;
  };
  const d = lock.chains[String(a.chain)];
  const pinned = d && Object.keys(d.pins).find((n) => n.toLowerCase() === name.toLowerCase());
  if (pinned) {
    const { fetchAbi } = await import('../abis/fetch.js');
    return { data: await fetchAbi(pinned, a.chain, d.generation) };
  }
  return { data: await (await import('../venues/live.js')).fetchLiveAbi(name, a.o, a.chain) };
}
