// v14 `previewWithdraw` vectors (test/fixtures/exit-rate-143.json, scripts/gen-exit-vectors.ts):
// `exitMuTerm` plus the integer `_quoteSame` law reproduce the chain's same-asset payout exactly.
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

describe(`same-asset exit = v14 previewWithdraw (Monad core, block ${fx.block})`, () => {
  const cWad = BigInt(fx.cWad);
  const toll = BigInt(fx.tollWad);
  for (const v of fx.vectors) {
    test(v.symbol, () => {
      const [R, L] = [BigInt(v.reserves), BigInt(v.liabilities)];
      const term = exitMuTerm(legCoverage(Number(R), Number(L)), Number(cWad) / 1e18, {
        ok: fx.ok,
        ownMark: v.priced,
        hooked: BigInt(v.invested) !== 0n,
      });
      const face = (BigInt(v.lp) * BigInt(v.indexWad)) / WAD;
      const mu = term === 'refused' ? 0n : term === 'cap' ? cWad : (R * WAD) / L;
      const gross = (face * mu) / WAD;
      const fee = (gross * toll + WAD - 1n) / WAD;
      expect(gross - (fee > gross ? gross : fee)).toBe(BigInt(v.amountOut));
      expect(face > gross ? face - gross : 0n).toBe(BigInt(v.haircut));
    });
  }
});
