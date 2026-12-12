/** The ABI generation this SDK build is pinned to: the one id sent as `?generation=` by the runtime
 * fetch and the postinstall script, and compared to the `x-btr-abi-generation` response header.
 * `abis.lock.json` chains.143.generation must equal it (asserted in test/abi-pin.test.ts).
 * `pool-v14-s14`: the live v14 pool (`storageVersion() == 14`), built from the dex-evm commit
 * recorded in `abis.lock.json` chains.143.source. */
export const ABI_GENERATION = 'pool-v14-s14';

/** The staged kernel upgrade (v15, protocol v2.3, `storageVersion() == 15`): bundled beside the live
 *  generation before it executes, pinned under `abis.lock.json` chains.143.staged, so a pool reads
 *  through its own `storageVersion()` on either side of the upgrade. Regenerated at the freeze from
 *  the built kernel (`BTR_ABI_GEN=pool-v15-s15`, see scripts/fetch-abis.ts). */
export const ABI_GENERATION_V15 = 'pool-v15-s15';

/** The bundled generation of each `Pool.storageVersion()` this SDK reads (chain 143): 5..9 the
 *  retired v1 pool, 12 the v2 pool before the v14 upgrade, 14 the live pool, 15 the staged v15. */
export const GENERATION_OF_STORAGE_VERSION: Readonly<Record<number, string>> = {
  5: 'pool-v1-s7',
  6: 'pool-v1-s7',
  7: 'pool-v1-s7',
  8: 'pool-v1-s7',
  9: 'pool-v1-s7',
  12: 'pool-v2-s12e',
  14: ABI_GENERATION,
  15: ABI_GENERATION_V15,
};

/** The ABI generation of a `storageVersion()` answer. Throws on any other version (13, 16, 0, ...):
 *  a pool is never decoded through a neighbouring generation's ABI. */
export function abiGenerationOf(storageVersion: number): string {
  const g = Object.hasOwn(GENERATION_OF_STORAGE_VERSION, storageVersion)
    ? GENERATION_OF_STORAGE_VERSION[storageVersion]
    : undefined;
  if (!g) throw new Error(`no ABI generation for storageVersion ${storageVersion}`);
  return g;
}
