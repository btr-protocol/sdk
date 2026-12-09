/**
 * v15 impact floor: bigint mirror of dex-evm `ImpactFloorLib.step` (feat/v15-rc), the law the pool
 * applies on an armed leg's clamped edge price in both `getSwapQuote` (RefPricingLib `_impact`) and
 * the swap (`ColdRef.impactV15`). `impactFloor.test.ts` replays test/v15/ImpactFloorVectors.sol
 * (px' and C3') exactly. All values are bigint; `/` floors; rounding is pro-pool as on chain.
 *
 * C3 (cold record word 3): D i24 @88 | tD u32 @112 | params @144 (A u16 | LAM u8 | CAP u8 | H u8 |
 * DZ u24), then the swap-armed bump SB u8 @208 | SW u8 @216 (D-047, SWAP-BUMP-SPEC). The bump
 * fields read 0 on a C3 written by a pool without them, so the bump term is a no-op there.
 */

export const IMPACT_Q = 1_000_000n;
const Q4 = 10n ** 24n;
const Q3 = 10n ** 18n;
/** `PoolConstantsLib.MAX_DISPERSION_PBPS`: the floor never moves px by more than 90% of mark. */
const MAXD = 900_000n;
const BPS = 10_000n;
const M8 = 0xffn;
const M16 = 0xffffn;
const M24 = 0xffffffn;
const M32 = 0xffffffffn;
const M128 = (1n << 128n) - 1n;

/** C3 bit offsets (`LayoutV14Lib.C3_IMP_*`). */
export const C3_IMP_D = 88n;
export const C3_IMP_TD = 112n;
export const C3_IMP_P = 144n;
/** Swap-armed bump fields inside the params (C3 @208 / @216). Pending the contract (D-047). */
const P_SB = 64n;
const P_SW = 72n;

export interface ImpactParams {
  /** ×10 pbps: floor A·g10 pbps at u = Q; 0 = disarmed. */
  a: number;
  /** Staleness slope, 0.1/s. */
  lam: number;
  /** Staleness cap, s. */
  cap: number;
  /** Half-life of D, s (0 = no memory). */
  h: number;
  /** Dead zone, ppm of max(R, L). */
  dz: number;
  /** Swap-armed bump, bps (0 = off; pending the contract). */
  sb: number;
  /** Swap-armed bump window, s. */
  sw: number;
}

/** The leg's params as stored in C3 (A..DZ, then SB/SW). */
export function impactParams(c3: bigint): ImpactParams {
  const p = c3 >> C3_IMP_P;
  return {
    a: Number(p & M16),
    lam: Number((p >> 16n) & M8),
    cap: Number((p >> 24n) & M8),
    h: Number((p >> 32n) & M8),
    dz: Number((p >> 40n) & M24),
    sb: Number((p >> P_SB) & M8),
    sw: Number((p >> P_SW) & M8),
  };
}

/** `ImpactFloorLib.size`: u = min(vol·Q / max(R, L), Q) ppm; Q on an empty book. `s0` = R | L << 128. */
export function impactSize(vol: bigint, s0: bigint): bigint {
  const r = s0 & M128;
  const l = s0 >> 128n;
  const n = l > r ? l : r;
  return vol >= n ? IMPACT_Q : (vol * IMPACT_Q) / n;
}

/** `ImpactFloorLib.decayed`: |D| at `now` (halved per H s, linear inside a half-life) and its sign. */
export function impactDecayed(c3: bigint, now: bigint): { m: bigint; neg: boolean } {
  const d = (c3 >> C3_IMP_D) & M24;
  const neg = d >> 23n !== 0n;
  let m = neg ? (1n << 24n) - d : d;
  const h = (c3 >> (C3_IMP_P + 32n)) & M8;
  const t = (c3 >> C3_IMP_TD) & M32;
  const dt = now > t ? now - t : 0n;
  if (h === 0n || dt / h >= 20n) return { m: 0n, neg };
  m >>= dt / h;
  m -= (m * (dt % h)) / (2n * h);
  return { m, neg };
}

/** F(a) = a⁴ up to Q, linear past it. */
function f(a: bigint): bigint {
  return a <= IMPACT_Q ? a * a * a * a : Q4 + 4n * Q3 * (a - IMPACT_Q);
}

/**
 * Swap-armed bump on price (SWAP-BUMP-SPEC, D-047), in px units, from the PRE-write tD:
 * `ceil(mark·SB·(SW − dt) / (SW·1e4))` while dt < SW, else 0. 0 whenever SB or SW is 0, which is
 * every C3 a pool without the field writes. Pending the contract: the final encoding and any U_arm
 * arming threshold are set by feat/v15-rc; re-pin the vectors when it lands.
 */
export function swapBumpAdj(mark: bigint, c3: bigint, now: bigint): bigint {
  const p = c3 >> C3_IMP_P;
  const sb = (p >> P_SB) & M8;
  const sw = (p >> P_SW) & M8;
  const td = (c3 >> C3_IMP_TD) & M32;
  if (sb === 0n || sw === 0n || td === 0n) return 0n;
  const dt = now > td ? now - td : 0n;
  if (dt >= sw) return 0n;
  const num = mark * sb * (sw - dt);
  const den = sw * BPS;
  return (num + den - 1n) / den;
}

/**
 * `ImpactFloorLib.step`: one armed leg's floor on `px` (the edge price after the v14 clamp) and
 * the C3 word after it. Unchanged (px, c3) when disarmed (A = 0), on vol 0 or when u floors to 0.
 * `obs` = the lane's observation second (`now` for an INTERNAL leg); `now` = block.timestamp.
 * Sell: px − adj (≥ 1); buy: px + adj. Then D = clamp(D + s·u, ±Q), tD = now.
 */
export function impactStep(
  px: bigint,
  mark: bigint,
  vol: bigint,
  s0: bigint,
  c3: bigint,
  obs: bigint,
  selling: boolean,
  now: bigint,
): { px: bigint; c3: bigint } {
  const p = (c3 >> C3_IMP_P) & ((1n << 64n) - 1n);
  if ((p & M16) === 0n || vol === 0n) return { px, c3 };
  const u = impactSize(vol, s0);
  if (u === 0n) return { px, c3 };
  const { m, neg } = impactDecayed(c3, now);
  const dz = (p >> 40n) & M24;
  let c = 0n;
  if (m === 0n || neg === selling) {
    c = f(m + u > dz ? m + u - dz : 0n) - f(m > dz ? m - dz : 0n);
  } else if (u > m + dz) {
    c = f(u - m - dz);
  }
  let adj = 0n;
  if (c !== 0n) {
    const age = obs >= now ? 0n : now - obs;
    const cap = (p >> 24n) & M8;
    const g10 = 10n + ((p >> 16n) & M8) * (age < cap ? age : cap);
    const num = mark * ((p & M16) * g10) * c;
    const den = u * Q4;
    adj = num / den + (num % den === 0n ? 0n : 1n);
  }
  let tot = adj + swapBumpAdj(mark, c3, now);
  let out = px;
  if (tot !== 0n) {
    const lim = (mark * MAXD) / IMPACT_Q;
    if (tot > lim) tot = lim;
    out = selling ? (px > tot ? px - tot : 1n) : px + tot;
  }
  let d1 = (neg ? -m : m) + (selling ? -u : u);
  if (d1 > IMPACT_Q) d1 = IMPACT_Q;
  if (d1 < -IMPACT_Q) d1 = -IMPACT_Q;
  const mask = (M24 << C3_IMP_D) | (M32 << C3_IMP_TD);
  const c3n =
    (c3 & ~mask) | ((BigInt.asUintN(24, d1) & M24) << C3_IMP_D) | ((now & M32) << C3_IMP_TD);
  return { px: out, c3: c3n };
}

/** The edge's output at a (floored) price, as RefPricingLib `_priceEdgeHop` books it at lift 1:
 *  sell `amountIn·px / 1e18`, buy `amountIn·1e18 / px`. */
export function impactEdgeOut(amountIn: bigint, px: bigint, selling: boolean): bigint {
  const wad = 10n ** 18n;
  return selling ? (amountIn * px) / wad : (amountIn * wad) / px;
}
