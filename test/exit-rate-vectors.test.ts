// v14 `previewWithdraw` vectors (test/fixtures/exit-rate-143.json, scripts/gen-exit-vectors.ts):
// `exitMuTerm` plus the integer `_quoteSame` law reproduce the chain's same-asset payout exactly.
// The lower-sweep cap and toll the preview pays (`capBounds`) have no view, and a degraded pool's
// `poolSolvencyWad` returns neither, so both are recovered from the largest-face leg and must then
// reproduce every other leg to the wei.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { exitMuTerm, legCoverage } from '../src/pool/liability.js';

const WAD = 10n ** 18n;
const fx = JSON.parse(
  readFileSync(new URL('./fixtures/exit-rate-143.json', import.meta.url), 'utf8'),
) as {
  block: number;
  cWad: string;
  ok: boolean;
  tollWad: string;
  vectors: {
    symbol: string;
    reserves: string;
    liabilities: string;
    indexWad: string;
    priced: boolean;
    invested: string;
    lp: string;
    amountOut: string;
    haircut: string;
  }[];
};

const rows = fx.vectors.map((v) => {
  const face = (BigInt(v.lp) * BigInt(v.indexWad)) / WAD;
  const gross = face - BigInt(v.haircut);
  return { ...v, face, gross, fee: gross - BigInt(v.amountOut) };
});
const big = rows.reduce((a, b) => (b.face > a.face ? b : a));
// gross = floor(face·cap/WAD), fee = ceil(gross·toll/WAD): the least words consistent with them.
const capWad = (big.gross * WAD + big.face - 1n) / big.face;
const tollWad = ((big.fee - 1n) * WAD) / big.gross + 1n;

describe(`same-asset exit = v14 previewWithdraw (Monad core, block ${fx.block})`, () => {
  test('the vectors cover a degraded pool and legs short of the cap', () => {
    expect(rows.length).toBe(5);
    expect(rows.some((r) => r.symbol === 'USDC')).toBe(true);
    expect(fx.ok).toBe(false);
    const cap = Number(capWad) / 1e18;
    expect(rows.filter((r) => legCoverage(Number(r.reserves), Number(r.liabilities)) < cap).length)
      .toBeGreaterThanOrEqual(3);
  });

  for (const r of rows) {
    test(r.symbol, () => {
      const [R, L] = [BigInt(r.reserves), BigInt(r.liabilities)];
      const cLeg = legCoverage(Number(R), Number(L));
      const term = exitMuTerm(cLeg, Number(capWad) / 1e18, {
        ok: fx.ok,
        ownMark: r.priced,
        hooked: BigInt(r.invested) !== 0n,
      });
      expect(term).toBe('cap');
      const gross = (r.face * capWad) / WAD;
      const fee = (gross * tollWad + WAD - 1n) / WAD;
      expect(gross - (fee > gross ? gross : fee)).toBe(BigInt(r.amountOut));
      expect(r.face - gross).toBe(BigInt(r.haircut));
      // The old law, face·min(c_leg, C), under-quotes every leg whose own c is below the cap.
      if (cLeg < Number(capWad) / 1e18)
        expect((r.face * ((R * WAD) / L)) / WAD).toBeLessThan(BigInt(r.amountOut));
    });
  }
});
