/** Regenerate `src/eth/rpcs.generated.ts` from the one RPC list, dex-evm `deployments/chains.json`
 *  `.rpc` (kept by `refresh-rpcs.ts`).
 *
 *   BTR_DEX_EVM=../dex-evm bun scripts/gen-rpcs.ts
 *
 * Only each chain's top rows land here: they go to the wallet's network prompt and to the browser's
 * residual reads, where a long list is a long list of third parties seeing a user's address. The
 * file's order is the back's (capacity), so the pick is NOT just the first two: not `paid`, and
 * ranked, among `browser` rows (any row when a chain has none), trusted host (see `lib/rpcUrl.ts`) with a real batch (`batch_max` >= 16, or unmeasured)
 * first, wide-batch next, then trusted narrow, then the rest. Within a tier, rows that both declare
 * `rps_total` go by the higher value (among their own slots); every other row keeps file order. The browser's multicall
 * coalescer sends wide batches, so `test/refresh-rpcs.test.ts` fails when a SERVED chain's picks
 * cannot take one. Every pick must pass `unusable`: a hand-edited key or http URL fails the run
 * rather than reaching a public file, a CSP header and a wallet prompt. The output is committed (a
 * Docker build has no sibling); `test/refresh-rpcs.test.ts` fails when it drifts. */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { $ } from 'bun';
import { SERVED_CHAINS } from '../src/venues/deployments.generated';
import { servedChainIds } from './gen-venues';
import { norm, operator, trusted, unusable } from './lib/rpcUrl';

/** RPCs handed to a wallet or read from a browser, per chain. */
export const TOP = 2;
/** Independent RPCs the front's quorum reads: three distinct operators, so one endpoint down still
 *  leaves two agreeing answers (the quorum needs two; a contradiction still refuses). Kept apart from
 *  TOP so the wallet's network prompt keeps its two rows. */
export const QUORUM_TOP = 3;
const MIN_BATCH = 16;
/** Hosts the generator never emits, per chain: an owner decision (Monad: the narrow sentio endpoints
 *  were dropped from the browser set, commit a9ed22a0f). Applied to the wallet and quorum lists alike,
 *  so a removal is made here, in the source of the output, not by hand-editing the generated file. */
export const EXCLUDED_HOSTS: Readonly<Record<number, readonly string[]>> = {
  143: ['monad-mainnet.rpc.sentio.xyz', 'rpc.sentio.xyz', 'gm.monad.at.htw.tech'],
};
const excluded = (chainId: number, url: string) =>
  (EXCLUDED_HOSTS[chainId] ?? []).includes(new URL(url).hostname);

type Row =
  | string
  | { url: string; batch_max?: number; rps_total?: number; paid?: boolean; browser?: boolean };

export function rpcsFromChains(
  file: { rpc: Record<string, Row[]> },
  top = TOP,
): Record<number, string[]> {
  const out: Record<number, string[]> = {};
  for (const [id, rows] of Object.entries(file.rpc).sort(([a], [b]) => Number(a) - Number(b))) {
    const rank = (r: Row) => {
      const url = norm(typeof r === 'string' ? r : r.url);
      const wide = typeof r === 'string' || !r.batch_max || r.batch_max >= MIN_BATCH;
      return (wide ? 0 : 2) + (trusted(Number(id), url) ? 0 : 1);
    };
    // Browser-callable rows only (`"browser": true`: a page on btr.markets passed CORS against
    // them). A chain with none falls back to any row: its list is a wallet prompt, and an
    // extension does not do CORS.
    const eligible = rows.filter(
      (r) => (typeof r === 'string' || !r.paid) && !excluded(Number(id), norm(typeof r === 'string' ? r : r.url)),
    );
    const web = eligible.filter((r) => typeof r !== 'string' && r.browser);
    // One operator per pick (R4C-6): a second row of an operator already picked only fills a short list.
    // Within a tier, rows that BOTH declare `rps_total` (the operator's total budget) order by the
    // higher value: rpc1 and rpc2 are one operator, and file order alone picked the 10 over the 28.
    // Undeclared rows keep their slot, so declaring it on one row never moves another chain's
    // picks. The declared rows of a tier are re-sorted among their own slots: a pairwise
    // "both declared" comparator is not transitive, and Array.sort on one would be undefined.
    const base = (web.length ? web : eligible)
      .map((r, i) => ({ r, i, k: rank(r) }))
      .sort((a, b) => a.k - b.k || a.i - b.i);
    const declared = (r: Row) => (typeof r === 'string' ? undefined : r.rps_total);
    const ordered = [...base];
    for (const k of new Set(base.map((x) => x.k))) {
      const slots = base.flatMap((x, s) => (x.k === k && declared(x.r) !== undefined ? [s] : []));
      const vals = slots
        .map((s) => base[s])
        .sort((a, b) => (declared(b.r) ?? 0) - (declared(a.r) ?? 0) || a.i - b.i);
      slots.forEach((s, j) => {
        ordered[s] = vals[j];
      });
    }
    const ranked = ordered.map(({ r }) => norm(typeof r === 'string' ? r : r.url));
    const seen = new Set<string>();
    const distinct = ranked.filter((u) => !seen.has(operator(u)) && seen.add(operator(u)));
    const picks = [...distinct, ...ranked.filter((u) => !distinct.includes(u))].slice(0, top);
    for (const u of picks) {
      const why = unusable(u, undefined);
      if (why) throw new Error(`gen-rpcs: chain ${id} ${u}: ${why}`);
    }
    if (picks.length) out[Number(id)] = picks;
  }
  return out;
}

/** Explicit endpoints the pinned dex-evm predates. Each is spliced into its chain's picks at the fixed
 *  slot `at` (0-based) after ranking, so it lands where the committed list has it regardless of rank.
 *  Monad: `monad.drpc.org` from dex-evm `aab257c8` (Dec 3, which replaced the htw endpoint); the 11-16
 *  pin (`3b832825`) lacks it. Drop the entry once the pin moves past `aab257c8`. */
export const INCLUDED_AT: Readonly<Record<number, { at: number; urls: readonly string[] }>> = {
  143: { at: 1, urls: ['https://monad.drpc.org'] },
};

/** Splices `INCLUDED_AT` into the picks and cuts the list to `top`. An included URL that fails `unusable`
 *  fails the run, as a ranked one does. */
export const withIncluded = (
  picks: Record<number, string[]>,
  top: number,
): Record<number, string[]> => {
  const out: Record<number, string[]> = { ...picks };
  for (const [id, { at, urls }] of Object.entries(INCLUDED_AT)) {
    for (const u of urls) {
      const why = unusable(u, undefined);
      if (why) throw new Error(`gen-rpcs: included chain ${id} ${u}: ${why}`);
    }
    const rest = (out[Number(id)] ?? []).filter((u) => !urls.includes(u));
    out[Number(id)] = [...rest.slice(0, at), ...urls, ...rest.slice(at)].slice(0, top);
  }
  return out;
};

/** Served chains whose quorum endpoints share an eTLD+1 operator: one DNS/operator compromise would pass unanimity.
 *  Empty = ok. Fails the generator run and `test/refresh-rpcs.test.ts`. */
export function sharedOperators(
  rpcs: Readonly<Record<number, readonly string[]>>,
  served: ReadonlyArray<{ chainId: number }>,
): string[] {
  return served.flatMap(({ chainId }) => {
    const urls = rpcs[chainId] ?? [];
    const ops = urls.map(operator);
    return new Set(ops).size === urls.length ? [] : [`chain ${chainId}: ${ops.join(', ')}`];
  });
}

/** Chains (of `ids`) whose quorum list is shorter than `QUORUM_TOP`. A quorum read needs two agreeing
 *  endpoints, so a chain with one refuses every read and one with two halts on any single outage. */
export const shortQuorums = (
  quorum: Readonly<Record<number, readonly string[]>>,
  ids: readonly number[],
): { chainId: number; n: number }[] =>
  ids
    .map((chainId) => ({ chainId, n: (quorum[chainId] ?? []).length }))
    .filter(({ n }) => n < QUORUM_TOP)
    .sort((a, b) => a.chainId - b.chainId);

export const render = (
  rpcs: Record<number, string[]>,
  quorum: Record<number, string[]> = rpcs,
  short: readonly { chainId: number; n: number }[] = [],
) => {
  const table = (name: string, t: Record<number, string[]>) =>
    `export const ${name}: Readonly<Record<number, readonly string[]>> = {
${Object.entries(t)
  .map(([id, urls]) => `  ${id}: [${urls.map((u) => JSON.stringify(u)).join(', ')}],`)
  .join('\n')}
};`;
  const shortNote = short.length
    ? `// QUORUM SHORT (fewer than ${QUORUM_TOP} endpoints): ${short.map(({ chainId, n }) => `${chainId} (${n})`).join(', ')}. A quorum read there needs two agreeing answers: one endpoint down halts it (two), or refuses it (one). Add endpoints in dex-evm chains.json.`
    : `// Every served chain has ${QUORUM_TOP} quorum endpoints.`;
  return `// GENERATED by scripts/gen-rpcs.ts from dex-evm deployments/chains.json \`.rpc\`: do not edit.
// Refresh the list with scripts/refresh-rpcs.ts, then regenerate.
${shortNote}

${table('CHAIN_RPCS', rpcs)}

/** The quorum's endpoints (\`QUORUM_TOP\` distinct operators per chain), a superset of the wallet's. */
${table('CHAIN_QUORUM_RPCS', quorum)}
`;
};

/** One origin list for the CSPs: the wallet picks and the quorum endpoints, both allowed. */
export const unionRpcs = (
  a: Readonly<Record<number, readonly string[]>>,
  b: Readonly<Record<number, readonly string[]>>,
): Record<number, string[]> => {
  const out: Record<number, string[]> = {};
  for (const m of [a, b])
    for (const [id, urls] of Object.entries(m))
      out[Number(id)] = [...new Set([...(out[Number(id)] ?? []), ...urls])];
  return out;
};

/** `rpc-origins.txt`: the origins of the SERVED chains' picks, one per line, sorted. The browser
 *  reads them on a WalletConnect session (the front's floor quorum), so every CSP the app runs
 *  under (front `sws.toml`, the docs service's HTML policy) must allow exactly these: one list,
 *  derived here, read by both. */
export const renderOrigins = (
  rpcs: Readonly<Record<number, readonly string[]>>,
  served: ReadonlyArray<{ chainId: number }>,
): string =>
  `${[...new Set(served.flatMap(({ chainId }) => (rpcs[chainId] ?? []).map((u) => new URL(u).origin)))].sort().join('\n')}\n`;

if (import.meta.main) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const dexEvm = process.env.BTR_DEX_EVM ?? join(root, '..', 'dex-evm');
  const src = join(dexEvm, 'deployments', 'chains.json');
  if (!existsSync(src)) console.log(`gen-rpcs: ${src} absent: keeping the committed list`);
  else {
    const out = join(root, 'src', 'eth', 'rpcs.generated.ts');
    const file = JSON.parse(readFileSync(src, 'utf8'));
    const rpcs = withIncluded(rpcsFromChains(file), TOP);
    const quorum = withIncluded(rpcsFromChains(file, QUORUM_TOP), QUORUM_TOP);
    // Every chain in the list is checked, served or not: a short one is named in the output.
    const short = shortQuorums(quorum, Object.keys(file.rpc).map(Number));
    const served = servedChainIds(dexEvm);
    for (const m of [rpcs, quorum])
      for (const id of Object.keys(m).map(Number)) if (!served.has(id)) delete m[id];
    const shared = [
      ...sharedOperators(rpcs, SERVED_CHAINS),
      ...sharedOperators(quorum, SERVED_CHAINS),
    ];
    if (shared.length)
      throw new Error(`gen-rpcs: quorum endpoints share an operator: ${shared.join('; ')}`);
    for (const { chainId, n } of short)
      console.warn(
        `gen-rpcs: chain ${chainId} has ${n} quorum endpoint(s), needs ${QUORUM_TOP}: quorum reads there are not fault-tolerant`,
      );
    writeFileSync(out, render(rpcs, quorum, short));
    writeFileSync(
      join(root, 'rpc-origins.txt'),
      renderOrigins(unionRpcs(rpcs, quorum), SERVED_CHAINS),
    );
    try {
      await $`bunx biome format --write ${out}`.cwd(root).quiet();
    } catch {
      // formatting is cosmetic: a checkout without biome still gets the list
    }
    console.log(`gen-rpcs: wrote ${out}`);
  }
}
