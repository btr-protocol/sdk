/** Build-time ABIs: the backend getAbi service is the SSoT, and `abis/<Name>.json` is the snapshot
 * of it this repo was reviewed against.
 *
 *   bun run fetch-abis                       # committed snapshot, else GET {api}/v1/abis/{Pool,Admin}
 *   BTR_API_URL=http://localhost:3000 bun run fetch-abis
 *
 * Source chain per target: the committed snapshot → backend → the sibling `../back/abis` checkout
 * (the bytes the backend bakes) → keep-existing → vendored `abis.fallback.ts` (STALE hot-path
 * minimum; keeps a fresh clone building, e.g. front Docker via SDK_REF).
 *
 * THE SNAPSHOT IS READ FIRST SO A BUILD NEVER DEPENDS ON THE LIVE API SERVING THE RELEASE IT IS
 * BUILDING. A contract release that re-pins the lock before the backend redeploys — or a front
 * rollback that moves `SDK_REF` back after the backend moved on — failed the pin on every
 * `bun install`, so no front hotfix could be built during the incident that needed one. The pin
 * itself is unchanged: the snapshot carries it like any other source, and misses it the same way.
 *
 * A forge artifact carries the contract's own entries only: the events and errors raised inside
 * a linked library (`PricingLib.ThresholdViolation`, `PoolLiquidityLib.Swapped`) are missing, and revert
 * data from one decodes to nothing. So a re-pin against a contract release reads the checkout
 * EXPLICITLY and merges the linked libraries' entries — the surface the backend bakes:
 *
 *   BTR_DEX_EVM=../dex-evm BTR_ABI_UPDATE=1 bun run fetch-abis   # after `forge build` there
 *
 * INTEGRITY IS A CONTENT PIN, NOT A SHAPE CHECK. `abis.lock.json` holds a normalised keccak of
 * each ABI (see `src/abis/hash.ts`) and NOTHING is written that misses its pin — not the backend's
 * answer, not a sibling artifact, not the file already on disk. The old check recomputed
 * `keccak(pinnedSignature)` and compared it to the constant it had just hashed, so a hostile
 * `/v1/abis` payload carrying the required signatures plus altered outputs, altered mutability or
 * extra entries passed unchanged; and a failed refresh kept a stale artifact and exited 0.
 *
 *   BTR_ABI_UPDATE=1 bun run fetch-abis   # re-pin after a deliberate contract release; REVIEW the
 *                                         # abis.lock.json diff, it is the whole trust anchor
 *   BTR_ABI_ALLOW_STALE=1 ...             # let the vendored STALE fallback through (offline build)
 *
 * Runs before every typecheck/test/build (package.json) and on postinstall, so consumers that
 * clone this repo (front via SDK_REF) compile with zero extra steps. Ends with a best-effort
 * `biome format --write` (warns, never throws: biome may be absent in a Docker build layer). */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { $ } from 'bun';
import { ABI_GENERATION } from '../src/abis/generation.js';
import { abiHash } from '../src/abis/hash.js';
import { ABI_FALLBACKS } from './abis.fallback.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const api = (process.env.BTR_API_URL ?? 'https://api.btr.markets').replace(/\/$/, '');
const lockPath = join(root, 'abis.lock.json');
const REPIN = process.env.BTR_ABI_UPDATE === '1';
/** A built dex-evm checkout; when set it is the ONLY source (the release being pinned). */
const DEX_EVM = process.env.BTR_DEX_EVM;
const ALLOW_STALE = process.env.BTR_ABI_ALLOW_STALE === '1';

const TARGETS = [
  {
    name: 'Pool',
    symbol: 'POOL_ABI',
    file: 'src/abis/Pool.ts',
    doc: 'Flat pool surface (swap/deposit/withdraw/view + pool-scoped admin entrypoints); library events and errors merged in.',
    fns: [
      'swap_qe',
      'deposit',
      'withdraw',
      'depositMin',
      'withdrawTo',
      'swapLiability',
      'previewWithdraw',
      'getAsset',
      'getSwapQuote',
      'getCoverageRatio',
      'getLPBalance',
    ],
    /** The v14 surface (storageVersion 14): hot doors, leg ids, pool-wide gates and kill bits.
     *  Checked on every source but the vendored hot-path fallback, which predates it. */
    surface: [
      'swapPrepaid',
      'swapCoopFlash',
      'swapCoop_cd',
      'flashLoan',
      'flash',
      'legEpoch',
      'legIdOf',
      'getLegs',
      'quoteGrossNet',
      'poolHalt',
      'swapGated',
      'depositGated',
      'hotGate',
      'inSwapGate',
      'storageVersion',
    ],
    events: ['Swap14', 'LiabilitySwapped'],
    pins: { 'swap_qe(address,address,uint256,uint256,address,uint256)': '0x01dc30b8' },
    /** v14 answers one address from several contracts: PoolHot (hot doors) falls back to PoolCold,
     *  which routes each selector to one facet. The pool's ABI is their union. */
    facets: [
      'PoolHot',
      'PoolCold',
      'ColdAdmin',
      'ColdLP',
      'ColdHooks',
      'ColdRef',
      'PoolMigratorV14',
    ],
    /** Entries in the dex-evm artifacts the LIVE pool does not answer (no selector in its runtime,
     *  checked by `test/live-v14.test.ts`). Facet-own immutable getters: PoolCold routes their
     *  selectors to ColdAdmin, which has none. Re-pin from the ops dex-evm.pin commit only. */
    drop: [
      'function:LP_ADMIN()',
      'function:HOOKS_ADMIN()',
      'function:REF_ADMIN()',
      'function:MIGRATOR_ADMIN()',
    ],
  },
  {
    name: 'Admin',
    symbol: 'ADMIN_ABI',
    file: 'src/abis/Admin.ts',
    doc: 'Singleton admin entrypoints (ERC-1967 proxy); governance ops via requestOp/execute.',
    fns: ['requestOp', 'cancelOp', 'haltAsset', 'unhaltAsset'],
    surface: [],
    events: [],
    pins: { 'requestOp(address,uint8,bytes32,bytes)': '0xf548551a' },
    facets: ['Admin'],
    drop: [],
  },
] as const;

type Target = (typeof TARGETS)[number];
type Param = { type: string; components?: Param[] };
type Entry = { type?: unknown; name?: unknown; inputs?: Param[] };

/** Canonical signature, tuples expanded (`f((uint256,address))`), so overloads never collide. */
const typeOf = (p: Param): string =>
  p.type.startsWith('tuple')
    ? `(${(p.components ?? []).map(typeOf).join(',')})${p.type.slice(5)}`
    : p.type;
const sigOf = (e: Entry): string => `${e.name}(${(e.inputs ?? []).map(typeOf).join(',')})`;

const selectorOf = (sig: string): string =>
  `0x${Buffer.from(keccak_256(new TextEncoder().encode(sig)))
    .toString('hex')
    .slice(0, 8)}`;

const publication = JSON.parse(readFileSync(lockPath, 'utf8'));
const lock: Record<string, string> = publication.bundled.pins;
const repinned: Record<string, string> = {};

/** Required fns present + selector canaries match; throws `integrity:` on mismatch.
 *  Cheap and shape-only — it exists to give a readable error, and to keep `BTR_ABI_UPDATE=1` from
 *  pinning something that is not the contract at all. The pin below is what actually decides. */
function checkShape(target: Target, abi: unknown[]): void {
  const fns = abi.filter((e) => (e as Entry).type === 'function') as Entry[];
  for (const name of target.fns) {
    if (!fns.some((e) => e.name === name))
      throw new Error(`integrity: ${target.name} ABI missing function ${name}`);
  }
  for (const [sig, want] of Object.entries(target.pins)) {
    const e = fns.find((f) => sigOf(f) === sig);
    if (!e) throw new Error(`integrity: ${target.name} ABI missing pinned ${sig}`);
    const got = selectorOf(sig);
    if (got !== want) throw new Error(`integrity: ${target.name} ${sig} -> ${got}, want ${want}`);
  }
}

/** The content pin. Every accepted ABI passes through here, whatever served it. */
function checkPin(target: Target, abi: unknown[]): void {
  const got = abiHash(abi);
  if (REPIN) {
    repinned[target.name] = got;
    if (lock[target.name] && lock[target.name] !== got) {
      console.log(`fetch-abis: RE-PIN ${target.name} ${lock[target.name]} -> ${got}`);
    }
    return;
  }
  const want = lock[target.name];
  if (!want) {
    throw new Error(
      `integrity: ${target.name} has no pin in abis.lock.json — run BTR_ABI_UPDATE=1 and review the diff`,
    );
  }
  if (got !== want) {
    throw new Error(`integrity: ${target.name} content hash ${got}, pinned ${want}`);
  }
}

/** Backend serves the lean array; forge artifacts wrap it under `abi`. Both accepted. */
function unwrap(v: unknown): unknown[] {
  const abi = Array.isArray(v) ? v : (v as { abi?: unknown }).abi;
  if (!Array.isArray(abi)) throw new Error('bad artifact: no abi array');
  return abi;
}

async function fromBackend(name: string): Promise<unknown[]> {
  const res = await fetch(`${api}/v1/abis/${name}?chain_id=143&generation=${ABI_GENERATION}`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`BTR API ${res.status} /v1/abis/${name}`);
  if (res.headers.get('x-btr-abi-generation') !== ABI_GENERATION)
    throw new Error(`backend generation differs from ${ABI_GENERATION}; use BTR_DEX_EVM`);
  return unwrap(await res.json());
}

/** The reviewed snapshot, committed beside the lock it hashes to. */
function fromCommitted(name: string): unknown[] | null {
  const p = join(root, 'abis', `${name}.json`);
  return existsSync(p) ? unwrap(JSON.parse(readFileSync(p, 'utf8'))) : null;
}

function fromSiblings(name: string): unknown[] | null {
  const p = join(root, '..', 'back', 'abis', `${name}.json`);
  return existsSync(p) ? unwrap(JSON.parse(readFileSync(p, 'utf8'))) : null;
}

/** Each facet's artifact ∪ the events and errors of every library it links, transitively, less
 *  the target's `drop` list. A multi-facet target leaves constructors out: one address answers
 *  several contracts (v14), so no single constructor describes it. A one-contract target keeps its
 *  constructor, as dex-evm `abi/` and the backend publish it (one rule, one hash on both sides).
 *  Two facets declaring one signature differently is a hard failure, never a pick. */
function fromDexEvm(t: Target): unknown[] {
  const artifact = (file: string) =>
    JSON.parse(readFileSync(join(DEX_EVM as string, 'out', file), 'utf8')) as {
      abi: Entry[];
      bytecode: { linkReferences?: Record<string, Record<string, unknown>> };
    };
  const abi: Entry[] = [];
  const seen = new Map<string, string>();
  const drop = new Set<string>(t.drop);
  const dropped = new Set<string>();
  const add = (e: Entry) => {
    if (e.type === 'constructor' && t.facets.length > 1) return;
    const k = `${e.type}:${sigOf(e)}`;
    if (drop.has(k)) {
      dropped.add(k);
      return;
    }
    const body = JSON.stringify(e);
    const prev = seen.get(k);
    if (prev === undefined) {
      seen.set(k, body);
      abi.push(e);
    } else if (prev !== body) throw new Error(`integrity: ${t.name} facets disagree on ${k}`);
  };
  const walk = (file: string, own: boolean) => {
    const a = artifact(file);
    for (const e of a.abi) if (own || e.type === 'event' || e.type === 'error') add(e);
    for (const [src, libs] of Object.entries(a.bytecode.linkReferences ?? {}))
      for (const lib of Object.keys(libs)) walk(`${src.split('/').pop()}/${lib}.json`, false);
  };
  for (const f of t.facets) walk(`${f}.sol/${f}.json`, true);
  // A drop that matched nothing is a stale list: the checkout is not the tree it was written for.
  const stale = [...drop].filter((k) => !dropped.has(k));
  if (stale.length) throw new Error(`integrity: ${t.name} drop list matched nothing: ${stale}`);
  return abi;
}

/** The artifact already on disk, read back through its own export so what is checked is exactly
 *  what the SDK will import. A previous run's output is not trusted for being a previous run's
 *  output; it carries the pin or it is not kept. */
async function fromExisting(t: Target): Promise<unknown[] | null> {
  const out = join(root, t.file);
  if (!existsSync(out)) return null;
  const mod = (await import(pathToFileURL(out).href)) as Record<string, unknown>;
  const abi = mod[t.symbol];
  return Array.isArray(abi) ? abi : null;
}

/** The v14 functions and the events a decoder binds by name (`Swap14`, the 8-field
 *  `LiabilitySwapped`). Not applied to the vendored fallback, a hot-path minimum without them. */
function checkSurface(target: Target, abi: unknown[]): void {
  for (const name of target.surface)
    if (!abi.some((e) => (e as Entry).type === 'function' && (e as Entry).name === name))
      throw new Error(`integrity: ${target.name} ABI missing function ${name}`);
  for (const name of target.events)
    if (!abi.some((e) => (e as Entry).type === 'event' && (e as Entry).name === name))
      throw new Error(`integrity: ${target.name} ABI missing event ${name}`);
}

/** A re-pin from a dex-evm checkout also writes the committed snapshot (`abis/<Name>.json`) and the
 *  chain-143 generation copy (`abis/generations/<ABI_GENERATION>/<Name>.json`) the runtime fetch
 *  bundles, pins both, and records the checkout's commits as the generation's source. */
const chain143 = publication.chains['143'] as {
  generation: string;
  source?: Record<string, unknown>;
  pins: Record<string, string>;
};
function writeGeneration(t: Target, abi: unknown[]): void {
  if (!(REPIN && DEX_EVM)) return;
  const text = `${JSON.stringify(abi, null, 2)}\n`;
  if ((TARGETS as readonly Target[]).includes(t))
    writeFileSync(join(root, 'abis', `${t.name}.json`), text);
  const dir = join(root, 'abis', 'generations', ABI_GENERATION);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${t.name}.json`), text);
  chain143.generation = ABI_GENERATION;
  chain143.pins[t.name] = abiHash(abi);
}
/** The checkout's commits (dex-evm and its `../shared`); refuses tracked `src` edits. */
async function checkoutSource(): Promise<{ dex_evm_commit: string; shared_commit: string }> {
  const head = async (dir: string) =>
    (await $`git -C ${dir} rev-parse HEAD`.quiet()).stdout.toString().trim();
  const dirty = (
    await $`git -C ${DEX_EVM} status --porcelain --untracked-files=no -- src`.quiet()
  ).stdout
    .toString()
    .trim();
  if (dirty)
    throw new Error(`fetch-abis: ${DEX_EVM} has tracked src edits; re-pin from a clean tree`);
  return {
    dex_evm_commit: await head(DEX_EVM as string),
    shared_commit: await head(join(DEX_EVM as string, '..', 'shared')),
  };
}
async function recordSource(): Promise<void> {
  if (!(REPIN && DEX_EVM)) return;
  chain143.source = { ...chain143.source, ...(await checkoutSource()) };
}

function write(t: Target, abi: unknown[], note: string): void {
  checkShape(t, abi);
  checkSurface(t, abi);
  checkPin(t, abi);
  writeGeneration(t, abi);
  writeFileSync(
    join(root, t.file),
    `// GENERATED — do not edit, do not commit. Rebuild with \`bun run fetch-abis\`.\n// Backend getAbi SSoT (GET {api}/v1/abis/${t.name}). ${t.doc} [${note}]\nimport type { Abi } from '../eth/abi.js';\n\nexport const ${t.symbol}: Abi = ${JSON.stringify(abi, null, 2)};\n`,
  );
}

/** Chain-143 generation files with no build-head export (`src/abis/Flash.ts` is a static surface):
 *  written and pinned only on a dex-evm re-pin. Contracts the upgrade did not touch (PoolFactory,
 *  AccessControl, LPToken, MarkStore) carry the previous generation's file and pin. */
const GENERATION_ONLY = [
  {
    name: 'Flash',
    fns: ['flashLoan', 'flashFee', 'FACTORY'],
    pins: {},
    surface: [],
    events: [],
    facets: ['Flash'],
    drop: [],
  },
] as unknown as Target[];
/** A STAGED generation (`BTR_ABI_GEN` other than the live `ABI_GENERATION`): a kernel upgrade's
 *  ABIs, bundled beside the live generation before the upgrade executes, so every pool decodes
 *  through the generation its own `storageVersion()` names on either side of the upgrade
 *  (`abiGenerationOf`). Written from a built dex-evm checkout only, to
 *  `abis/generations/<gen>/`, pinned under `chains.143.staged.<gen>`; the build-head exports, the
 *  snapshot and the bundled pins stay on the live generation. Contracts the upgrade does not
 *  replace carry the live generation's file and pin. One command per freeze:
 *
 *   BTR_DEX_EVM=<built dex-evm> BTR_ABI_GEN=pool-v15-s15 BTR_ABI_UPDATE=1 bun scripts/fetch-abis.ts */
const STAGED_GEN = process.env.BTR_ABI_GEN;
/** The facets a staged generation's Pool answers from (v15: `PoolPush` owns `publishMarks`,
 *  `ColdSolv` the solvency levers). The `drop` list is the target's own. */
const STAGED_POOL_FACETS: Record<string, string[]> = {
  'pool-v15-s15': [
    'PoolHot',
    'PoolPush',
    'PoolCold',
    'ColdAdmin',
    'ColdLP',
    'ColdHooks',
    'ColdRef',
    'ColdSolv',
    'PoolMigratorV14',
  ],
};
if (STAGED_GEN && STAGED_GEN !== ABI_GENERATION) {
  if (!(REPIN && DEX_EVM))
    throw new Error('fetch-abis: a staged generation needs BTR_DEX_EVM and BTR_ABI_UPDATE=1');
  const facets = STAGED_POOL_FACETS[STAGED_GEN];
  const sv = Number(/-s(\d+)$/.exec(STAGED_GEN)?.[1]);
  if (!facets || !Number.isInteger(sv))
    throw new Error(`fetch-abis: unknown staged generation ${STAGED_GEN}`);
  const dir = join(root, 'abis', 'generations', STAGED_GEN);
  mkdirSync(dir, { recursive: true });
  const pins: Record<string, string> = {};
  const targets = [
    ...TARGETS.map((t) => (t.name === 'Pool' ? { ...t, facets } : t)),
    ...GENERATION_ONLY,
  ] as Target[];
  for (const t of targets) {
    const abi = fromDexEvm(t);
    checkShape(t, abi);
    checkSurface(t, abi);
    writeFileSync(join(dir, `${t.name}.json`), `${JSON.stringify(abi, null, 2)}\n`);
    pins[t.name] = abiHash(abi);
    console.log(`fetch-abis: staged ${STAGED_GEN} ${t.name} ${pins[t.name]}`);
  }
  for (const [name, pin] of Object.entries(chain143.pins)) {
    if (pins[name]) continue;
    const live = join(root, 'abis', 'generations', ABI_GENERATION, `${name}.json`);
    writeFileSync(join(dir, `${name}.json`), readFileSync(live));
    pins[name] = pin;
    console.log(`fetch-abis: staged ${STAGED_GEN} ${name} carried from ${ABI_GENERATION}`);
  }
  const c = publication.chains['143'];
  c.staged = {
    ...c.staged,
    [STAGED_GEN]: { storage_version: sv, pins, source: await checkoutSource() },
  };
  writeFileSync(lockPath, `${JSON.stringify(publication, null, 2)}\n`);
  console.log('fetch-abis: abis.lock.json staged — REVIEW THE DIFF before committing');
  process.exit(0);
}

/** Ordered sources. Each is tried in turn and each must clear the pin; the first that does wins.
 *  A source that fails the PIN is not a transport failure — it is the case this script exists for,
 *  so it stops the build instead of falling through to the next source. */
for (const t of TARGETS) {
  const sources: { note: string; load: () => Promise<unknown[] | null> }[] = DEX_EVM
    ? [{ note: 'dex-evm checkout', load: async () => fromDexEvm(t) }]
    : [
        // Skipped on a re-pin: `BTR_ABI_UPDATE=1` exists to read the live surface, not the snapshot.
        ...(REPIN ? [] : [{ note: 'committed snapshot', load: async () => fromCommitted(t.name) }]),
        { note: 'backend', load: () => fromBackend(t.name) },
        { note: 'sibling checkout', load: async () => fromSiblings(t.name) },
        { note: 'existing artifact', load: () => fromExisting(t) },
      ];

  let done = false;
  const tried: string[] = [];
  for (const s of sources) {
    let abi: unknown[] | null;
    try {
      abi = await s.load();
    } catch (e) {
      tried.push(`${s.note}: ${(e as Error).message}`);
      continue;
    }
    if (!abi) {
      tried.push(`${s.note}: absent`);
      continue;
    }
    // Reached here with bytes in hand: a pin failure is a real integrity failure, not a blink.
    write(t, abi, s.note);
    // Named on every path: which source answered is the fact an operator needs during a release
    // or rollback window, and with the snapshot read first the happy path is no longer the
    // backend, so a silent success hid which ABI the build actually compiled against.
    console.log(`fetch-abis: ${t.name} from ${s.note}${tried.length ? ` (${tried[0]})` : ''}`);
    done = true;
    break;
  }

  if (done) continue;

  const fb = ABI_FALLBACKS[t.name];
  if (!fb) throw new Error(`fetch-abis: no ${t.name} ABI (${tried.join('; ')})`);
  if (!ALLOW_STALE && !REPIN) {
    // The vendored fallback is a hot-path MINIMUM, so it cannot carry the pin of the real ABI.
    // Silently writing it is how a build produced a working binary against an ABI nobody reviewed.
    throw new Error(
      `fetch-abis: ${t.name} unavailable (${tried.join('; ')}) and the vendored fallback is STALE — set BTR_ABI_ALLOW_STALE=1 to build against it deliberately`,
    );
  }
  checkShape(t, fb as unknown[]);
  writeFileSync(
    join(root, t.file),
    `// GENERATED — do not edit, do not commit. Rebuild with \`bun run fetch-abis\`.\n// Backend getAbi SSoT (GET {api}/v1/abis/${t.name}). ${t.doc} [STALE vendored fallback]\nimport type { Abi } from '../eth/abi.js';\n\nexport const ${t.symbol}: Abi = ${JSON.stringify(fb, null, 2)};\n`,
  );
  console.warn(
    `fetch-abis: ${t.name} from STALE vendored fallback — NOT pinned (${tried.join('; ')})`,
  );
}

if (REPIN && DEX_EVM) {
  for (const t of GENERATION_ONLY) {
    const abi = fromDexEvm(t);
    checkShape(t, abi);
    writeGeneration(t, abi);
    console.log(`fetch-abis: ${t.name} generation file from dex-evm checkout`);
  }
  const prev = publication.chains['143'].previous as
    | Record<string, { pins: Record<string, string> }>
    | undefined;
  for (const [gen, { pins }] of Object.entries(prev ?? {})) {
    for (const [name, pin] of Object.entries(pins)) {
      const dst = join(root, 'abis', 'generations', ABI_GENERATION, `${name}.json`);
      if (existsSync(dst) || chain143.pins[name] !== pin) continue;
      writeFileSync(dst, readFileSync(join(root, 'abis', 'generations', gen, `${name}.json`)));
      console.log(`fetch-abis: ${name} carried from ${gen} (unchanged on chain)`);
    }
  }
}

await recordSource();
if (REPIN) {
  writeFileSync(
    lockPath,
    `${JSON.stringify({ ...publication, bundled: { ...publication.bundled, pins: { ...lock, ...repinned } } }, null, 2)}\n`,
  );
  console.log('fetch-abis: abis.lock.json re-pinned — REVIEW THE DIFF before committing');
}

try {
  await $`bunx biome format --write ${TARGETS.map((t) => t.file)}`.cwd(root).quiet();
} catch {
  console.log('fetch-abis: biome format skipped (biome unavailable)');
}
console.log(`fetch-abis: ${TARGETS.map((t) => t.name).join(' + ')} up to date`);
