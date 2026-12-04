/** Regenerate `src/abis/solidity.generated.ts` and `flagsLayout.generated.ts` from dex-evm `tools/consts.py`.
 *
 *   bun run fetch-abis                         # siblings ../dex-evm and BTR_DEX_EVM_V13 when present
 *   BTR_DEX_EVM=../dex-evm BTR_DEX_EVM_V13=../dex-evm-v13 bun scripts/gen-constants.ts
 *
 * Both flag generations are evaluated by dex-evm's `tools/consts.py` from each checkout's own .sol
 * (never from a committed `abi/constants.json`, which goes stale between pins). The v13 checkout
 * has no default: the v12 sibling would emit v12 bits as v13.
 *
 * solc keeps neither enum ordinals nor `internal constant` values in an ABI, so this surface
 * cannot ride the getAbi path `fetch-abis.ts` uses. It was hand-maintained instead, and the file
 * said `.generated` while carrying a "MAINTAINED BY HAND" header — eight copies of one flag bit
 * across five repos, found drifting once per audit. dex-evm now publishes them from its own
 * sources (`tools/consts.py`, covered by `tools/abi-gen.py --check`); this reads that file.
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
// Checked before any write: a v12-only run must not leave half the mirror regenerated.
const v13Dir = process.env.BTR_DEX_EVM_V13;
if (!v13Dir) {
  throw new Error(
    'gen-constants: BTR_DEX_EVM_V13 is unset. Point it at a dex-evm main checkout (v13 flag layout); there is no default, because the v12 sibling would emit v12 bits as v13',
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

type Consts = {
  enums: Record<string, Record<string, number>>;
  delays: Record<string, Record<string, number>>;
  flags: Record<string, number>;
  pool: Record<string, number>;
  pricing: Record<string, number>;
  perms: Record<string, number>;
};
/** `tools/consts.py` evaluates the declaring .sol at this checkout's pin. Output is JSON on stdout. */
const consts = async (dir: string): Promise<Consts> => {
  const r =
    await $`python3 -B -c ${'import sys; sys.path.insert(0, "tools"); import consts; sys.stdout.write(consts.build())'}`
      .cwd(dir)
      .quiet()
      .nothrow();
  if (r.exitCode !== 0) {
    throw new Error(
      `gen-constants: tools/consts.py failed in ${dir}: ${r.stderr.toString().trim()}`,
    );
  }
  return JSON.parse(r.stdout.toString());
};
const c: Consts = await consts(dexEvm);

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
  '// GENERATED from dex-evm tools/consts.py by `bun scripts/gen-constants.ts`. Do not edit.',
  '// Generation: the v12 source (dex-evm 8bb1d40a, the live poolImpl). v13 bits: flagsLayout.generated.ts.',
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

const group = (title: string, values: Record<string, number>): void => {
  lines.push(`// ${title}`);
  for (const [k, v] of Object.entries(values)) {
    if (typeof v === 'number') lines.push(`export const ${k} = ${v};`);
  }
  lines.push('');
};
group('`Asset.flags` / `RiskConfig.flags` bits and masks (PoolConstantsLib).', c.flags);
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

writeFileSync(out, `${lines.join('\n')}\n`);
console.log(`gen-constants: wrote src/abis/solidity.generated.ts from ${dexEvm}`);

// Flag layouts by storage generation; `flagsLayoutOf` (src/abis/flagsLayout.ts) picks one per pool.
// v12 is THIS source: the generation the live poolImpl runs (0x997d3716…, codehash 0x2c5b8c76…, recorded
// in dex-evm deployments by 47de139f). Its bytecode carries KNOWN_FLAGS_MASK 0xFFFF and no 0xFFFB, which
// is the 8bb1d40a constant set (STALE_GRACE_BIT 4), not 47de139f's constants (mask 65531, no
// STALE_GRACE_BIT). BTR_DEX_EVM is a checkout of 8bb1d40a; its committed abi/constants.json is stale
// (HOOK_FLAGS_MASK 1, no OpType.UPDATE_FEE_FLOOR), so the values come from `tools/consts.py` run on
// that tree. v13 is `BTR_DEX_EVM_V13` (required). Each source is checked against the layout it
// claims, so a checkout on the wrong side fails here.
const flagsOut = join(root, 'src', 'abis', 'flagsLayout.generated.ts');
if (c.flags.FLAGS_LAYOUT !== undefined) {
  throw new Error(`gen-constants: ${dexEvm} is a v13 checkout; pin BTR_DEX_EVM to the v12 release`);
}
// v12 numbering: STALE_GRACE_BIT is bit 2 (4). v13 moved it to 16; a v13 value here means the wrong side.
if (c.flags.STALE_GRACE_BIT !== 4) {
  throw new Error(
    `gen-constants: ${dexEvm} STALE_GRACE_BIT ${c.flags.STALE_GRACE_BIT} is not the v12 bit 4; pin BTR_DEX_EVM to the 8bb1d40a checkout`,
  );
}
const c13 = await consts(v13Dir);
if (c13.flags.FLAGS_LAYOUT !== 1)
  throw new Error(`gen-constants: ${v13Dir} has no FLAGS_LAYOUT = 1`);
// v13 moved STALE_GRACE_BIT to 16; a v12 value here means the wrong side.
if (c13.flags.STALE_GRACE_BIT !== 16) {
  throw new Error(
    `gen-constants: ${v13Dir} STALE_GRACE_BIT ${c13.flags.STALE_GRACE_BIT} is not the v13 bit 16; pin BTR_DEX_EVM_V13 to dex-evm main`,
  );
}
// The v12 release's consts.py list predates these four constants; the deployed library carries them
// and the v12 word sets them (back pins the values in crates/common/src/flags.rs). FLAGS_LAYOUT is a
// store byte, not a flag bit, so it is dropped from every emitted word.
const V12_EXTRA_FLAGS = {
  CLASS_ROWS_BIT: 1 << 7,
  KNEE_BIT: 1 << 1,
  DEPEG_MASK: 0xf000,
  DEPEG_SHIFT: 12,
} as const;
const flagWords = (values: Record<string, number>): string[] =>
  Object.entries(values)
    .filter(([k, v]) => k !== 'FLAGS_LAYOUT' && typeof v === 'number')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `  ${k}: ${v},`);
writeFileSync(
  flagsOut,
  [
    '// GENERATED from dex-evm tools/consts.py by `bun scripts/gen-constants.ts`. Do not edit.',
    '/** Flag-word bits per storage generation. FLAGS_V12 = dex-evm 8bb1d40a (the live poolImpl generation); FLAGS_V13 = dex-evm main (next generation, not yet live). Read through `flagsLayoutOf`, never by name. */',
    'export const FLAGS_V12 = {',
    ...flagWords({ ...c.flags, ...V12_EXTRA_FLAGS }),
    '} as const;',
    'export const FLAGS_V13 = {',
    ...flagWords(c13.flags),
    '} as const;',
    '',
  ].join('\n'),
);
console.log(
  `gen-constants: wrote src/abis/flagsLayout.generated.ts (v12 ${dexEvm}, v13 ${v13Dir})`,
);

// Same posture `fetch-abis.ts` takes: the output is committed, so it has to satisfy `biome check`,
// but biome may be absent in a Docker build layer — warn, never throw.
try {
  await $`bunx biome format --write ${[out, storeOut, flagsOut].filter((f) => existsSync(f))}`
    .cwd(root)
    .quiet();
} catch {
  console.log('gen-constants: biome format skipped (biome unavailable)');
}
