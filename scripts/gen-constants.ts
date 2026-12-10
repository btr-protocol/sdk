/** Regenerate `src/abis/solidity.generated.ts` from dex-evm `tools/consts.py`.
 *
 *   bun run fetch-abis                         # siblings ../dex-evm (v12) and BTR_DEX_EVM_V13
 *   BTR_DEX_EVM=<dex-evm @ 3b832825> BTR_DEX_EVM_V13=<dex-evm @ e3472d0f> bun scripts/gen-constants.ts
 *
 * solc keeps neither enum ordinals nor `internal constant` values in an ABI, so this surface
 * cannot ride the getAbi path `fetch-abis.ts` uses. It was hand-maintained instead, and the file
 * said `.generated` while carrying a "MAINTAINED BY HAND" header — eight copies of one flag bit
 * across five repos, found drifting once per audit. dex-evm publishes them from its own sources:
 * `tools/consts.py` evaluates the declaring .sol, and this runs it on each checkout (never the
 * committed `abi/constants.json`, which goes stale between pins).
 *
 * Two generations. The top-level constants are v12, the numbering every reader here speaks:
 * BTR_DEX_EVM is dex-evm 3b832825, the tree that recorded the live poolImpl 0x997d3716…
 * (codehash 0x2c5b8c76…, `deployments/143-v2.impl-hashes`; its bytecode carries that tree's
 * `MarkP8Lib.CONF_FINE` and `KNOWN_FLAGS_MASK` 0xFFFF). One exception: 3b832825 links its
 * libraries at addresses already on chain (`script/lib/ChainParams.sol` `*_PIN`, set by e6c56529
 * "repin pool and admin libs to solar"), built from a tree without the post-inflow push, so the
 * live `HOOK_FLAGS_MASK` is that tree's `HOOK_PRE_OUTFLOW` (see `LIVE_OVERRIDES`). consts.py on
 * e6c56529 and 3b832825 differs in exactly that value and `OpType.UPDATE_FEE_FLOOR` (live Admin
 * 0x9a3f… has `executeUpdateFeeFloor`), so one override beats a third checkout. `FLAGS_V13` is
 * the raw `Asset.flags` numbering of a storageVersion-14 pool: BTR_DEX_EVM_V13 is dex-evm
 * e3472d0f, the source of the v14 impl M2 installs (f8a3e6e4). Read a v14 word through `canonicalFlags` (src/pool/flags.ts),
 * never through the v12 names. Each checkout is checked against the generation it claims, before
 * anything is written.
 *
 * The OUTPUT IS COMMITTED, unlike `Pool.ts`: a fresh clone (front's Docker build via `SDK_REF`)
 * has no `dex-evm` sibling, and a build that silently emitted no constants would typecheck and
 * ship zeros. Absent the sibling this is a no-op that says so; `test/solidity-mirror.test.ts`
 * is what fails when the committed file has drifted from a checkout that IS present. */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { $ } from 'bun';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dexEvm = process.env.BTR_DEX_EVM ?? join(root, '..', 'dex-evm');
const source = join(dexEvm, 'tools', 'consts.py');
const out = join(root, 'src', 'abis', 'solidity.generated.ts');
const storeSource = join(dexEvm, 'abi', 'MarkStoreP8.json');
const storeOut = join(root, 'src', 'abis', 'MarkStore.ts');

if (!existsSync(source)) {
  console.log(`gen-constants: ${source} absent — keeping the committed mirror`);
  process.exit(0);
}

type Consts = {
  enums: Record<string, Record<string, number>>;
  delays: Record<string, Record<string, number>>;
  flags: Record<string, number>;
  pool: Record<string, number>;
  pricing: Record<string, number>;
  perms: Record<string, number>;
};
/** `tools/consts.py` run in `dir` (it resolves `../shared` itself): JSON on stdout. */
const consts = async (dir: string): Promise<Consts> => {
  const py =
    'import sys; sys.path.insert(0, "tools"); import consts; sys.stdout.write(consts.build())';
  const r = await $`python3 -B -c ${py}`.cwd(dir).quiet().nothrow();
  if (r.exitCode !== 0) {
    throw new Error(
      `gen-constants: tools/consts.py failed in ${dir}: ${r.stderr.toString().trim()}`,
    );
  }
  return JSON.parse(r.stdout.toString());
};
const c = await consts(dexEvm);
// v12 numbering: STALE_GRACE_BIT is bit 2 and there is no FLAGS_LAYOUT. dex-evm main is v13.
if (c.flags.FLAGS_LAYOUT !== undefined || c.flags.STALE_GRACE_BIT !== 4) {
  throw new Error(
    `gen-constants: ${dexEvm} is not the v12 numbering (STALE_GRACE_BIT ${c.flags.STALE_GRACE_BIT}); point BTR_DEX_EVM at dex-evm 3b832825`,
  );
}
// Values the live linked libraries hold that 3b832825's source does not. Each asserts the source
// value it replaces, so moving the BTR_DEX_EVM pin fails here until the override is re-derived.
// HOOK_FLAGS_MASK: live PoolConfigLib 0x22169178… (POOLCONFIG_PIN, linked by poolImpl 0x997d3716…)
// rejects `flags & 0xfffffffe` (PUSH4 at pc 6569) and has no `pushable()` call: mask = bit 0 only.
// 3b832825 says HOOK_PRE_OUTFLOW | HOOK_POST_INFLOW (9), a push no live library can arm; its
// PUSH_BIT (1 << 2) would collide with STALE_GRACE_BIT and is not mirrored either.
const LIVE_OVERRIDES: Record<string, { source: number; live: number; why: string }> = {
  HOOK_FLAGS_MASK: {
    source: c.flags.HOOK_PRE_OUTFLOW | (1 << 3),
    live: c.flags.HOOK_PRE_OUTFLOW,
    why: 'live PoolConfigLib 0x22169178… (POOLCONFIG_PIN) checks `flags & 0xfffffffe`: HOOK_PRE_OUTFLOW only; dex-evm 3b832825 source says 9',
  },
};
for (const [k, o] of Object.entries(LIVE_OVERRIDES)) {
  if (c.flags[k] !== o.source) {
    throw new Error(
      `gen-constants: ${k} is ${c.flags[k]} at ${dexEvm}, the override expects ${o.source}; re-derive it from the live libraries`,
    );
  }
  c.flags[k] = o.live;
}
const v13Dir = process.env.BTR_DEX_EVM_V13;
if (!v13Dir) {
  throw new Error(
    'gen-constants: BTR_DEX_EVM_V13 is unset; point it at dex-evm e3472d0f (no default: the v12 sibling would emit v12 bits as v13)',
  );
}
const c13 = await consts(v13Dir);
if (c13.flags.FLAGS_LAYOUT !== 1 || c13.flags.STALE_GRACE_BIT !== 16) {
  throw new Error(
    `gen-constants: ${v13Dir} is not the v13 numbering (FLAGS_LAYOUT ${c13.flags.FLAGS_LAYOUT}); point BTR_DEX_EVM_V13 at dex-evm e3472d0f`,
  );
}

// The launch mark store's (P8) push + lane-governance surface (halt/unhalt/register/reanchor/
// setAuth), called at the Pool impl. The Arc fleet is V4 and keeps `ExternalOracleV4.ts`; pick by the deployment
// record's wire, never by assuming one.
if (existsSync(storeSource)) {
  const abi = readFileSync(storeSource, 'utf8').trimEnd();
  writeFileSync(
    storeOut,
    `// GENERATED from dex-evm/abi/MarkStoreP8.json by \`bun scripts/gen-constants.ts\`. Do not edit.\n/**\n * MarkStoreP8 - both tiers' marks in the Pool impl: push + lane governance, called at the impl.\n *\n * Reads go through \`PoolFactory.getFeed\`/\`feedOf\`. Push calldata is raw segments\n * (\`oracle/wire.ts\`), never encoded through this ABI.\n */\nimport type { Abi } from '../eth/abi.js';\n\nexport const MARK_STORE_ABI: Abi = ${abi};\n`,
  );
  console.log('gen-constants: wrote src/abis/MarkStore.ts');
}

/** Docs are per-enum and live HERE: `consts.py` emits values, not prose. */
const ENUM_DOC: Record<string, string> = {
  OpType:
    'Second arg of `Admin.requestOp` / `execute` / `cancelOp`. Grouped by timelock tier, so a member added to a group SHIFTS every ordinal after it.',
  BatchOp: 'Risk-op selector for `Admin.batchRiskOp`.',
  Resource:
    'Subsystem tag carried by `Err.NotFound` / `Err.FeatureDisabled` and friends. Ordered by MEANING, so ordinals move when a member joins its group.',
  Tier: 'Index into the packed `AccessControl.GOV_DELAYS()` word (3 x uint32 seconds). See `govDelays` in src/governance.',
  Role: 'Key of `AccessControl.pendingRole` and of `queueRole`/`executeRole`/`cancelRole`.',
};

const lines: string[] = [
  '// GENERATED from dex-evm tools/consts.py (v12: 3b832825, FLAGS_V14: e3472d0f) by `bun scripts/gen-constants.ts`. Do not edit.',
  '',
  '/**',
  ' * Solidity enum ordinals and internal constants',
  ' * @module @btr-protocol/sdk/abis',
  ' *',
  ' * solc keeps neither in the ABI, so neither can be fetched the way `POOL_ABI` is. dex-evm',
  ' * publishes them from its own sources via `tools/consts.py`; this file is that output, typed.',
  ' * `test/solidity-mirror.test.ts` re-parses the declaring `.sol` and fails on any divergence.',
  ' */',
  '',
];

for (const [name, members] of Object.entries(c.enums)) {
  const doc = ENUM_DOC[name];
  if (!doc) throw new Error(`gen-constants: no doc for enum ${name} — add one`);
  lines.push(`/** ${doc} */`);
  lines.push(`export const ${name} = {`);
  for (const [k, v] of Object.entries(members)
    .filter(([, v]) => typeof v === 'number')
    .sort((a, b) => a[1] - b[1])) {
    lines.push(`  ${k}: ${v},`);
  }
  lines.push('} as const;');
  lines.push(`export type ${name} = (typeof ${name})[keyof typeof ${name}];`);
  lines.push('');
}

const group = (
  title: string,
  values: Record<string, number>,
  deprecated: (k: string, v: number) => string | undefined = () => undefined,
): void => {
  lines.push(`// ${title}`);
  for (const [k, v] of Object.entries(values)) {
    if (typeof v !== 'number') continue;
    const why = [LIVE_OVERRIDES[k] && `${LIVE_OVERRIDES[k].why}.`, deprecated(k, v)].filter(
      Boolean,
    );
    if (why.length) lines.push(`/** ${why.join(' ')} */`);
    lines.push(`export const ${k} = ${v};`);
  }
  lines.push('');
};
// The live pool is v14: a v12 name whose value differs in the v14 numbering (or is gone from it)
// is kept only as a deprecated alias for v12 words and `canonicalFlags` folds. Same-valued names
// (HALT_BIT, HALT_MASK, FEED_HALT_BIT, ...) read either word and stay plain.
group(
  '`Asset.flags` / `RiskConfig.flags` bits and masks (PoolConstantsLib), v12 numbering (storageVersion <= 12).',
  c.flags,
  (k, v) => {
    if (c13.flags[k] === v) return undefined;
    const v14 =
      c13.flags[k] === undefined
        ? '`FLAGS_V14` (no v14 counterpart: gates are pool-wide, `swapGated()`/`depositGated()`)'
        : `\`FLAGS_V14.${k}\``;
    return `@deprecated v12 numbering: valid on a storageVersion <= 12 word or a \`canonicalFlags\` fold only. A raw v14 word reads through ${v14}.`;
  },
);
group('Pool wire constants (PoolConstantsLib).', c.pool);
group('Staleness (PricingLib).', c.pricing);
group(
  '`AccessControl.perms` lanes (ConstantsLib). Bits 0-15 are the leg gate bits themselves (DEPOSIT_GATED, SWAP_GATED).',
  c.perms,
);

lines.push('/** Packed `ConstantsLib` timelock schedules, seconds per `Tier`. */');
lines.push('export const GOV_DELAYS = {');
for (const [name, tiers] of Object.entries(c.delays)) {
  lines.push(`  ${name}: {`);
  for (const [t, v] of Object.entries(tiers)) {
    if (typeof v === 'number') lines.push(`    ${t}: ${v},`);
  }
  lines.push('  },');
}
lines.push('} as const;');
lines.push('');
lines.push('/**');
lines.push(
  ' * Ops whose timelock key ignores `subject` (`Admin._keyOf` returns `_key(pool, opId)`). Every',
);
lines.push(
  ' * other op keys on `(pool, opId, subject)`, so cancelling one with `subject = 0` computes a key',
);
lines.push(' * nothing was queued under and reverts `NoPending` instead of vetoing.');
lines.push(' */');
lines.push('export const POOL_SCOPED_OPS: readonly OpType[] = [');
for (const op of ['UPDATE_TREASURY', 'UPDATE_FEES', 'UPDATE_POOL_ADMIN', 'UPDATE_SWAP_GATE']) {
  if (!(op in c.enums.OpType)) throw new Error(`gen-constants: OpType.${op} is gone`);
  lines.push(`  OpType.${op},`);
}
lines.push('];');
lines.push('');
lines.push(
  '/** Raw `Asset.flags` bits of a storageVersion-14 pool (`PoolConstantsLib` FLAGS_LAYOUT 1, dex-evm e3472d0f): 0 HALT, 1 SWAP_ENABLED, 2 FLASH_ENABLED, 3 COOP_ENABLED, 4 STALE_GRACE, 5 PEGGED, 6 TOKEN_EXOTIC, 7 CLASS_ROWS, 8 KNEE, 9-12 DEPEG code; pool-wide gates GATE_SWAPS 1, GATE_DEPOSITS 2. NOT the v12 numbering above. */',
);
lines.push('export const FLAGS_V14 = {');
for (const [k, v] of Object.entries(c13.flags)) {
  if (typeof v === 'number') lines.push(`  ${k}: ${v},`);
}
lines.push('} as const;');
lines.push(
  '/** @deprecated The flags layout is named for the pool that stores it: use `FLAGS_V14`. */',
);
lines.push('export const FLAGS_V13 = FLAGS_V14;');

writeFileSync(out, `${lines.join('\n')}\n`);
console.log(`gen-constants: wrote src/abis/solidity.generated.ts from ${source}`);

// Same posture `fetch-abis.ts` takes: the output is committed, so it has to satisfy `biome check`,
// but biome may be absent in a Docker build layer — warn, never throw.
try {
  await $`bunx biome format --write ${[out, storeOut].filter((f) => existsSync(f))}`
    .cwd(root)
    .quiet();
} catch {
  console.log('gen-constants: biome format skipped (biome unavailable)');
}
