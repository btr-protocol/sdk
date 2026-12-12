/** Chain-scoped deployment ABIs. Build-head exports are separate decode/build surfaces. */
import lock from '../../abis.lock.json' with { type: 'json' };
import accessControlV1 from '../../abis/generations/pool-v1-s7/AccessControl.json' with {
  type: 'json',
};
import adminV1 from '../../abis/generations/pool-v1-s7/Admin.json' with { type: 'json' };
import poolV1 from '../../abis/generations/pool-v1-s7/Pool.json' with { type: 'json' };
import poolFactoryV1 from '../../abis/generations/pool-v1-s7/PoolFactory.json' with {
  type: 'json',
};
import accessControlS12 from '../../abis/generations/pool-v2-s12e/AccessControl.json' with {
  type: 'json',
};
import adminS12 from '../../abis/generations/pool-v2-s12e/Admin.json' with { type: 'json' };
import poolS12 from '../../abis/generations/pool-v2-s12e/Pool.json' with { type: 'json' };
import poolFactoryS12 from '../../abis/generations/pool-v2-s12e/PoolFactory.json' with {
  type: 'json',
};
import accessControl from '../../abis/generations/pool-v14-s14/AccessControl.json' with {
  type: 'json',
};
import admin from '../../abis/generations/pool-v14-s14/Admin.json' with { type: 'json' };
import flash from '../../abis/generations/pool-v14-s14/Flash.json' with { type: 'json' };
import lpToken from '../../abis/generations/pool-v14-s14/LPToken.json' with { type: 'json' };
import markStore from '../../abis/generations/pool-v14-s14/MarkStore.json' with { type: 'json' };
import pool from '../../abis/generations/pool-v14-s14/Pool.json' with { type: 'json' };
import poolFactory from '../../abis/generations/pool-v14-s14/PoolFactory.json' with {
  type: 'json',
};
import accessControlV15 from '../../abis/generations/pool-v15-s15/AccessControl.json' with {
  type: 'json',
};
import adminV15 from '../../abis/generations/pool-v15-s15/Admin.json' with { type: 'json' };
import flashV15 from '../../abis/generations/pool-v15-s15/Flash.json' with { type: 'json' };
import lpTokenV15 from '../../abis/generations/pool-v15-s15/LPToken.json' with { type: 'json' };
import markStoreV15 from '../../abis/generations/pool-v15-s15/MarkStore.json' with { type: 'json' };
import poolV15 from '../../abis/generations/pool-v15-s15/Pool.json' with { type: 'json' };
import poolFactoryV15 from '../../abis/generations/pool-v15-s15/PoolFactory.json' with {
  type: 'json',
};
import { btrFetchRaw, getApiRoot } from '../api.js';
import type { Abi } from '../eth/abi.js';
import { ABI_GENERATION, ABI_GENERATION_V15 } from './generation.js';
import { abiHash } from './hash.js';

type Pins = Record<string, string>;
type Deployment = {
  generation: string;
  pins: Pins;
  /** Earlier generations of the same chain, still readable (history, exits): their own pins. */
  previous?: Record<string, { pins: Pins }>;
  /** A kernel upgrade not executed yet (bundled, read by `storageVersion()`): its own pins. */
  staged?: Record<string, { pins: Pins }>;
};
const chains: Record<string, Deployment> = lock.chains;
/** The retired v1 generation, still bundled so chain 143 can read a v1 Pool on the exit path. */
const V1 = 'pool-v1-s7';
/** Chain 143 generations served from the bundle, never the wire. The live generation carries every
 *  pinned name (the back may not serve it yet); earlier ones carry what decodes their history. */
const BUNDLED: Record<string, Record<string, Abi>> = {
  [ABI_GENERATION_V15]: {
    Pool: poolV15 as Abi,
    Admin: adminV15 as Abi,
    PoolFactory: poolFactoryV15 as Abi,
    AccessControl: accessControlV15 as Abi,
    Flash: flashV15 as Abi,
    LPToken: lpTokenV15 as Abi,
    MarkStore: markStoreV15 as Abi,
  },
  [ABI_GENERATION]: {
    Pool: pool as Abi,
    Admin: admin as Abi,
    PoolFactory: poolFactory as Abi,
    AccessControl: accessControl as Abi,
    Flash: flash as Abi,
    LPToken: lpToken as Abi,
    MarkStore: markStore as Abi,
  },
  'pool-v2-s12e': {
    Pool: poolS12 as Abi,
    Admin: adminS12 as Abi,
    PoolFactory: poolFactoryS12 as Abi,
    AccessControl: accessControlS12 as Abi,
  },
  [V1]: {
    Pool: poolV1 as Abi,
    Admin: adminV1 as Abi,
    PoolFactory: poolFactoryV1 as Abi,
    AccessControl: accessControlV1 as Abi,
  },
};

/** The pins of `generation` on `chainId`: the live one, a recorded earlier one or a staged one. */
function pinsOf(chainId: number, generation: string): Pins | undefined {
  const d = chains[String(chainId)];
  if (!d) return undefined;
  if (generation === d.generation) return d.pins;
  for (const g of [d.previous, d.staged])
    if (g && Object.hasOwn(g, generation)) return g[generation].pins;
  return undefined;
}
for (const [generation, abis] of Object.entries(BUNDLED)) {
  if (generation === V1) continue; // pinned by the back's generation table, not this lock
  const pins = pinsOf(143, generation);
  for (const [name, abi] of Object.entries(abis))
    if (!pins || abiHash(abi) !== pins[name])
      throw new Error(`fetchAbi: bundled ${generation} ${name} misses its chain/generation pin`);
}
/** HTTP 400 on an ABI request: the back does not serve the requested generation (unknown,
 * malformed, retired, or not mapped to the chain). Every request carries a generation and the
 * gateway masks the error body (`{"error":"bad request"}`), so the status alone decides.
 * Distinguishable from a transport failure so a caller can show a degraded state. */
// Consumers check `err.code === 'unknown_generation'`.
export class AbiUnknownGenerationError extends Error {
  readonly code = 'unknown_generation';
  constructor(
    readonly abiName: string,
    readonly chainId: number,
    readonly generation: string,
  ) {
    super(`BTR ABI unknown_generation ${generation} (${abiName} on chain ${chainId})`);
    this.name = 'AbiUnknownGenerationError';
  }
}
export type AbiWithMeta = {
  abi: Abi;
  /** The generation the back stamped in `x-btr-abi-generation`; null when the header is absent (an older back). */
  generation: string | null;
  chainId: number;
};

const hot = new Map<string, AbiWithMeta>();

function context(chainId: number, generation?: string): string {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('invalid ABI chain id');
  const pinned = chains[String(chainId)];
  const selected = generation ?? pinned?.generation;
  if (!selected) throw new Error('ABI generation required for an unpinned chain');
  if (pinned && selected !== V1 && !pinsOf(chainId, selected))
    throw new Error('ABI generation differs from chain pin');
  return selected;
}

/** Omitting chainId preserves the legacy mainnet call; new callers should always pass it.
 * No localStorage cache. Cache identity includes API origin, chain, generation and name.
 * A header naming another generation is refused; an absent header comes back as `generation: null`.
 * A pinned chain refuses changed ABI content. */
export function fetchAbiWithMeta(
  name: string,
  opts: { chainId?: number; generation?: string } = {},
): Promise<AbiWithMeta> {
  return load(name, opts, false);
}

/** The ABI only. Refuses a response whose generation header is absent or not the one requested. */
export async function fetchAbi(name: string, chainId = 143, generation?: string): Promise<Abi> {
  return (await load(name, { chainId, generation }, true)).abi;
}

/** One load for both surfaces. `requireGeneration` refuses an absent header before the body is read.
 * Only a generation-attested response is cached, so a refused or unattested one is refetched. */
async function load(
  name: string,
  opts: { chainId?: number; generation?: string },
  requireGeneration: boolean,
): Promise<AbiWithMeta> {
  const chainId = opts.chainId === undefined ? 143 : opts.chainId;
  const selected = context(chainId, opts.generation);
  const pins = pinsOf(chainId, selected);
  const canonical =
    Object.keys({ ...pins, ...BUNDLED[selected] }).find(
      (n) => n.toLowerCase() === name.toLowerCase(),
    ) ?? name;
  if (!/^[a-zA-Z0-9]{1,64}$/.test(canonical)) throw new Error('invalid ABI name');
  const own = chainId === 143 && Object.hasOwn(BUNDLED, selected) ? BUNDLED[selected] : undefined;
  if (own && Object.hasOwn(own, canonical))
    return { abi: own[canonical], generation: selected, chainId };
  if (selected === V1)
    throw new Error(`ABI ${canonical} has no bundled ${V1} copy; ${V1} never goes to the wire`);
  if (chains[String(chainId)] && !(pins && Object.hasOwn(pins, canonical)))
    throw new Error(`ABI ${canonical} has no pin on chain ${chainId}; refused`);
  const key = `${getApiRoot()}:${chainId}:${selected}:${canonical.toLowerCase()}`;
  const cached = hot.get(key);
  if (cached) return cached;
  const res = await btrFetchRaw(abiPath(canonical, chainId, selected), { timeoutMs: 10_000 });
  if (res.status === 400) throw new AbiUnknownGenerationError(canonical, chainId, selected);
  if (!res.ok) throw new Error(`BTR ABI ${res.status} ${canonical} on chain ${chainId}`);
  const generation = res.headers.get('x-btr-abi-generation');
  if (generation !== null && generation !== selected)
    throw new Error('ABI response generation differs from requested generation');
  if (generation === null && requireGeneration)
    throw new Error('ABI response generation differs from requested generation');
  const abi = JSON.parse(res.body);
  if (!Array.isArray(abi)) throw new Error('invalid ABI response');
  const pin = pins && Object.hasOwn(pins, canonical) ? pins[canonical] : undefined;
  if (pin && abiHash(abi) !== pin) throw new Error('ABI response misses chain/generation pin');
  const meta: AbiWithMeta = { abi: abi as Abi, generation, chainId };
  if (generation !== null) hot.set(key, meta);
  return meta;
}

export function resetFetchAbiCacheForTest(): void {
  hot.clear();
}
const abiPath = (name: string, chainId: number, generation: string): string => {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('invalid ABI chain id');
  return `/v1/abis/${encodeURIComponent(name)}?chain_id=${chainId}&generation=${encodeURIComponent(generation)}`;
};
export const getAbiUrl = (name: string, chainId: number, generation: string): string =>
  `${getApiRoot()}${abiPath(name, chainId, generation)}`;
// Source mirror only; this URL does not establish a deployment generation.
export function getAbiGithubUrl(name: string) {
  return `https://github.com/btr-protocol/abis/blob/main/${name}.json`;
}
