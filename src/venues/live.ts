// Live registry client: reads deployments from the API, falls back to the baked record.
// Live wins on disagreement (warning returned). Read-only; no signing.

import { type ApiOpts, btrJson, withChainId } from '../api.js';
import { type Address, isAddress } from '../eth/types.js';
import { type ChainVenue, DEPLOYED_VENUES } from './deployments.generated.js';
import { chainVenue, defaultChainId, eqAddr } from './registry.js';

/** One constant: the registry endpoint (`?chainId=<id>` is appended). */
export const REGISTRY_PATH = '/v1/registry';

export interface LivePool {
  address: Address;
  tag: string;
  symbols: string[];
  /** `live` | `superseded` | ... as served; absent/null is normalized to `live` on parse. */
  status?: string;
  generation?: string;
}

export interface LiveRegistry {
  chainId: number;
  name: string;
  contracts: Record<string, Address>;
  tokens: Record<string, Address>;
  /** status=live pools: the only ones compared against the baked copy. */
  pools: LivePool[];
  /** Pools the API serves with any other status (superseded generations), not compared. */
  otherPools: LivePool[];
  /** The API says part of the payload is degraded (roster/abis may be null). Not an error. */
  degraded: boolean;
  /** Embedded roster, null when degraded. */
  roster: unknown | null;
  /** Embedded ABI index (`{generation,index,item,names}`), null when degraded. */
  abis: unknown | null;
  /** `live` = API answered; `baked` = fetch failed, generated file used. */
  source: 'live' | 'baked';
  warnings: string[];
  /** Baked keys the server does not serve (not an error). */
  info: string[];
}

function addrMap(label: string, m: unknown): Record<string, Address> {
  if (!m || typeof m !== 'object') throw new Error(`${label}: not an object`);
  const entries: [string, Address][] = [];
  for (const [k, v] of Object.entries(m)) {
    if (v === null) continue; // null = not served: treated as missing
    if (typeof v !== 'string' || !isAddress(v)) throw new Error(`${label}.${k}: bad address`);
    entries.push([k, v]);
  }
  return Object.fromEntries(entries);
}

/** Validate the live wire; throws on any malformed address. */
// biome-ignore lint/suspicious/noExplicitAny: untyped JSON wire
export function parseLive(j: any): Omit<LiveRegistry, 'source' | 'warnings' | 'info'> {
  if (!j || typeof j.chainId !== 'number') throw new Error('registry: no chainId');
  if (j.pools !== undefined && !Array.isArray(j.pools)) throw new Error('registry: bad pools');
  // biome-ignore lint/suspicious/noExplicitAny: untyped JSON wire
  const all: LivePool[] = (j.pools ?? []).map((p: any) => {
    if (typeof p?.address !== 'string' || !isAddress(p.address))
      throw new Error(`pool ${p?.tag}: bad address`);
    if (typeof p.tag !== 'string' || !p.tag) throw new Error('pool: missing tag');
    if (p.symbols !== undefined && !Array.isArray(p.symbols))
      throw new Error(`pool ${p.tag}: bad symbols`);
    return {
      address: p.address,
      tag: p.tag,
      symbols: p.symbols ?? [],
      status: p.status ?? 'live',
      generation: p.generation,
    };
  });
  // Duplicate = same tag in the same effective status (generations legitimately share a tag
  // across live/superseded, but the live set must have unique tags).
  const seen = new Set<string>();
  for (const p of all) {
    const key = JSON.stringify([p.tag, p.status]);
    if (seen.has(key)) throw new Error(`pool ${p.tag}: duplicate tag`);
    seen.add(key);
  }
  const pools = all.filter((p) => p.status === 'live');
  return {
    otherPools: all.filter((p) => p.status !== 'live'),
    degraded: j.degraded === true || j.roster?.degraded === true || !j.roster || !j.abis,
    roster: j.roster ?? null,
    abis: j.abis ?? null,
    chainId: j.chainId,
    name: String(j.name ?? ''),
    contracts: addrMap('contracts', j.contracts),
    tokens: addrMap('tokens', j.tokens),
    pools,
  };
}

function bakedRegistry(chainId: number): LiveRegistry {
  const v: ChainVenue = chainVenue(chainId);
  return {
    chainId,
    name: '',
    contracts: v.contracts,
    tokens: v.tokens,
    pools: v.pools,
    otherPools: [],
    degraded: true, // baked copy: no roster/abis, not live
    roster: null,
    abis: null,
    source: 'baked',
    warnings: [],
    info: [],
  };
}

/** The contracts the SDK pins: each one the built-in copy has must be served live, same address. */
export const CONTRACT_ALLOWLIST = [
  'accessControl',
  'admin',
  'coopArb',
  'flash',
  'markStoreP8',
  'poolFactory',
  'poolLens',
  'router',
] as const;

/** Both directions. `hard` = live disagrees with a baked address or serves one baked lacks
 *  (changed, new or renamed key); `soft` = baked-only keys (impls/adapters the live shape omits). */
function diff(live: Record<string, string>, baked: Record<string, string>, what: string) {
  const hard: string[] = [];
  const soft: string[] = [];
  for (const [k, a] of Object.entries(live)) {
    if (!Object.hasOwn(baked, k)) hard.push(`${what}.${k}: live ${a}, absent from baked`);
    else if (!eqAddr(a, baked[k]!)) hard.push(`${what}.${k}: live ${a} != baked ${baked[k]}`);
  }
  for (const k of Object.keys(baked))
    if (!Object.hasOwn(live, k)) soft.push(`${what}.${k}: baked only`);
  return { hard, soft };
}

/** Tag->address map; rejects duplicate tags so the comparison never depends on order. */
function poolMap(pools: readonly LivePool[]): Record<string, Address> {
  const seen = new Set<string>();
  for (const p of pools) {
    if (seen.has(p.tag)) throw new Error(`pool ${p.tag}: duplicate tag`);
    seen.add(p.tag);
  }
  return Object.fromEntries(pools.map((p) => [p.tag, p.address]));
}

export interface RegistryOpts extends ApiOpts {
  /** Accept live data that disagrees with the baked record (warnings still returned). */
  trustLive?: boolean;
  /** Only way to get baked data: return it, with a warning, when the live fetch fails. */
  fallback?: 'baked';
}

/**
 * Live registry for `chainId` (default: baked default chain). Throws when the fetch fails
 * (unless `fallback: 'baked'`), when live disagrees with baked, or when the chain has no baked
 * record to check against (unless `trustLive`). Callers never get baked data silently.
 */
export async function fetchRegistry(chainId?: number, o: RegistryOpts = {}): Promise<LiveRegistry> {
  const id = chainId ?? defaultChainId();
  let live: ReturnType<typeof parseLive>;
  try {
    live = parseLive(await btrJson(withChainId(REGISTRY_PATH, id), o));
    if (live.chainId !== id) throw new Error(`asked chain ${id}, got ${live.chainId}`);
  } catch (e) {
    if (o.fallback !== 'baked')
      throw new Error(`live registry fetch failed: ${(e as Error).message}`);
    const b = bakedRegistry(id); // throws if chain not baked either
    b.warnings.push(`live fetch failed (${(e as Error).message}); using baked deployments`);
    return b;
  }
  const hard: string[] = [];
  const soft: string[] = [];
  const v = DEPLOYED_VENUES[id];
  if (!v) hard.push(`chain ${id}: no baked record to verify live against`);
  else {
    for (const k of CONTRACT_ALLOWLIST) {
      const b = v.contracts[k];
      const l = live.contracts[k];
      if (!b) continue;
      if (!l) hard.push(`contracts.${k}: baked ${b}, not served live`);
      else if (!eqAddr(l, b)) hard.push(`contracts.${k}: live ${l} != baked ${b}`);
    }
    for (const k of Object.keys(v.contracts))
      if (!(k in live.contracts)) soft.push(`contracts.${k}: baked only`);
    for (const [what, l, b] of [
      ['tokens', live.tokens, v.tokens],
      ['pools', poolMap(live.pools), poolMap(v.pools)],
    ] as const) {
      const d = diff(l, b, what);
      hard.push(...d.hard);
      // a baked-only pool is a pool the live API no longer serves: that is a real mismatch
      (what === 'pools' ? hard : soft).push(...d.soft);
    }
  }
  if (hard.length && !o.trustLive)
    throw new Error(
      `live registry disagrees with baked deployments (pass trustLive to accept): ${hard.join('; ')}`,
    );
  return { ...live, source: 'live', warnings: hard, info: soft };
}

// biome-ignore lint/suspicious/noExplicitAny: untyped JSON wire
const sameChain = (j: any, chainId: number, what: string): unknown => {
  if (j && typeof j === 'object' && j.chainId !== undefined && j.chainId !== chainId)
    throw new Error(`${what}: asked chain ${chainId}, got ${j.chainId}`);
  return j;
};

export const fetchRoster = async (chainId: number, o: ApiOpts = {}): Promise<unknown> =>
  sameChain(await btrJson(withChainId('/v1/roster', chainId), o), chainId, 'roster');

/** Roster for `chainId`: the one embedded in the registry when present, else `/v1/roster`.
 *  `degraded` is the registry's flag (a degraded roster is returned, not thrown on). */
export async function rosterFor(
  chainId: number,
  o: RegistryOpts = {},
): Promise<{ roster: unknown; degraded: boolean; source: 'registry' | 'roster' }> {
  const r = await fetchRegistry(chainId, o);
  if (r.roster)
    return {
      roster: sameChain(r.roster, chainId, 'roster'),
      degraded: r.degraded,
      source: 'registry',
    };
  return { roster: await fetchRoster(chainId, o), degraded: true, source: 'roster' };
}

/** ABI index for a chain: `{chainId, generation, names, source, storageVersion}`. */
export const fetchAbis = async (chainId: number, o: ApiOpts = {}): Promise<unknown> =>
  sameChain(await btrJson(withChainId('/v1/abis', chainId), o), chainId, 'abis');

export const fetchLiveAbi = (name: string, o: ApiOpts = {}, chainId?: number): Promise<unknown> => {
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error(`bad ABI name: ${name}`);
  return btrJson(
    chainId === undefined ? `/v1/abis/${name}` : withChainId(`/v1/abis/${name}`, chainId),
    o,
  );
};
