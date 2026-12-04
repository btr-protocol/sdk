/**
 * Pool flag-word layout by storage generation.
 *
 * The bits moved at v14 (`PEGGED` 8 -> 32, `COOP_ENABLED` 2048 -> 8, `KNOWN_FLAGS_MASK` and the
 * depeg field), so a word decodes only under the layout of the pool it was read from. The layout is
 * picked from the pool's `storageVersion` at runtime, never from a deploy date: a pool below 14 (the
 * live v12 pool, and the v1 pools at 5..9) keeps the v12 bits, and the switch happens when its
 * `storageVersion()` reads 14.
 */
import { FLAGS_V12, FLAGS_V14 } from './flagsLayout.generated.js';

export { FLAGS_V12, FLAGS_V14 };

/** First `storageVersion` whose pool writes the v14 flag word. */
export const FLAGS_LAYOUT_FIRST_VERSION = 14;

export type FlagsLayout = typeof FLAGS_V12 | typeof FLAGS_V14;

/** The bit set for a pool's flag word. Unknown, absent or below-14 versions read v12. */
export const flagsLayout = (storageVersion: number | undefined): FlagsLayout =>
  storageVersion !== undefined &&
  Number.isInteger(storageVersion) &&
  storageVersion >= FLAGS_LAYOUT_FIRST_VERSION
    ? FLAGS_V14
    : FLAGS_V12;
