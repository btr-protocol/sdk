/** `OpTypeV14` (src/pool/layout.v14.generated.ts) against the v13 sibling's `IPool.sol`.
 *
 *  The v12 `OpType` mirror is generated from a tree that predates v14 members (OPEN_GATES and up),
 *  so the v14 ordinals are hand-mirrored and this test re-parses the declaring enum from the
 *  e3472d0f checkout (`BTR_DEX_EVM_V13`, pinned in test.yml). Hard failure when it is absent: a
 *  skip would make a drifted ordinal look like a pass.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OpTypeV14 } from '../src/pool/layout.v14.generated';

const V13 = process.env.BTR_DEX_EVM_V13 ?? join(import.meta.dir, '..', '..', 'dex-evm-v13');
const IPOOL = join(V13, 'src', 'interfaces', 'IPool.sol');
if (!existsSync(IPOOL)) {
  throw new Error(
    'v14-optype.test.ts needs the v13 sibling (dex-evm e3472d0f) — set BTR_DEX_EVM_V13 or clone it beside this repo',
  );
}

/** Members of `enum OpType`, in declaration order (= ordinal order). Comments stripped first. */
function opTypeMembers(code: string): string[] {
  const m = /enum\s+OpType\s*\{([^}]*)\}/.exec(code);
  if (!m) throw new Error('enum OpType not found in IPool.sol');
  return m[1]!
    .replace(/\/\/[^\n]*/g, '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

describe('OpTypeV14', () => {
  test('ordinals match IPool.sol at dex-evm e3472d0f', () => {
    const members = opTypeMembers(readFileSync(IPOOL, 'utf8'));
    expect(Object.fromEntries(members.map((n, i) => [n, i]))).toEqual({ ...OpTypeV14 });
  });

  test('v14 appends OPEN_GATES after UPDATE_FEE_FLOOR without renumbering', () => {
    expect(OpTypeV14.UPDATE_FEE_FLOOR).toBe(16);
    expect(OpTypeV14.OPEN_GATES).toBe(17);
  });
});
