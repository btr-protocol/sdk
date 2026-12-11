/**
 * v15 impact floor + swap-armed bump: bigint mirror of dex-evm `ImpactFloorLib.step`
 * (feat/v15-arm-on-D: D-057 arm on carried D, D-058 bump sized kB·disp_live),
 * the law the pool applies on an armed leg's clamped edge price in both `getSwapQuote`
 * (RefPricingLib `_impact`) and the swap (`ColdRef.impactV15`). `impactFloor.test.ts` replays the
 * contract's vectors (px' and C3') exactly. All values are bigint; `/` floors; rounding is pro-pool
 * as on chain.
 *
 * C3 (cold record word 3): D i24 @88 | tD u32 @112 | params u96 @144 (A u16 | LAM u8 | CAP u8 |
 * H u8 | DZ u24 | KB u8 | SW u8 | UA u16) | AL u8 @240 (swap arm lag tD − tA + 1, 0 = none).
 * `PoolLens.impact` returns C3 >> 88. A tag-14 pool owns none of these bits (`LegV14.impactC3`
 * masks them), so the law is a no-op there.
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
export const C3_IMP_AL = 240n;
const M96 = (1n << 96n) - 1n;
/** Swap-armed bump fields inside the params (`ImpactFloorLib.P_SB/P_SW/P_UA`; the SB slot holds kB). */
const P_SB = 64n;
/** kB unit: 1/20 (0.05×) of disp_live per step. */
const KB_DEN = 20n;
/** `ImpactFloorLib.MAX_KB`: 100 = 5× disp_live. */
export const IMPACT_MAX_KB = 100;
const P_SW = 72n;
const P_UA = 80n;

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
  /** Swap-armed bump scale kB, 0.05× of disp_live (25 = 1.25×; 0 = off; ≤ `IMPACT_MAX_KB`). */
  kb: number;
  /** Swap-armed bump window, s (0 iff kB = 0). */
  sw: number;
  /** Arming level, ppm of max(R, L): a swap leaving |D'| ≥ UA arms the bump. */
  ua: number;
}

/** The leg's params as stored in C3 (A..DZ, then KB/SW/UA). */
export function impactParams(c3: bigint): ImpactParams {
  const p = c3 >> C3_IMP_P;
  return {
    a: Number(p & M16),
    lam: Number((p >> 16n) & M8),
    cap: Number((p >> 24n) & M8),
    h: Number((p >> 32n) & M8),
    dz: Number((p >> 40n) & M24),
    kb: Number((p >> P_SB) & M8),
    sw: Number((p >> P_SW) & M8),
    ua: Number((p >> P_UA) & M16),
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

/**
 * disp_live: the leg's dispersion as its curve walk prices it (`RefPricingLib._calculateDispersion`,
 * `SwapKernel._edge` `disp`): minDisp + σ·vega / 1e4, capped at MAXD (pbps = 1e-6 of price).
 * `sigmaPbps` = the lane word's σ as the pool reads it (`decodeStoreWord`, minSigma floor).
 */
export function impactDisp(sigmaPbps: bigint, vegaBps: bigint, minDispPbps: bigint): bigint {
  const d = minDispPbps + (sigmaPbps * vegaBps) / BPS;
  return d > MAXD ? MAXD : d;
}

/** F(a) = a⁴ up to Q, linear past it. */
function f(a: bigint): bigint {
  return a <= IMPACT_Q ? a * a * a * a : Q4 + 4n * Q3 * (a - IMPACT_Q);
}

/** `MarkWordLib` stale law defaults: a 0 field of the lane class's CLS_C entry reads these. */
export const GRACE_S = 3n;
export const FGRACE_S = 10n;

/**
 * `MarkWordLib.staleThresholds`: (grace, free window) of a leg, in seconds. `ttl` = the lane's class
 * ttl (s); `flagged` = the leg's STALE_GRACE flag; `clsC` = the lane class's 36-bit CLS_C entry
 * (grace u8 | flagged grace u8 << 8 | ...; 0 for an unclassed lane); `codes` = the leg's KEY grace
 * codes (u20 @232: graceSecs + 1 | flaggedGraceSecs + 1 << 10; they override the class and the
 * horizon); `hz` = the lane's horizon (`horizonOf`: S_HORIZON byte capped at the class hMax, 0 when
 * hMax is 0). Both capped at ttl/2; a horizon only relaxes the free window.
 */
export function staleThresholds(
  ttl: bigint,
  flagged: boolean,
  clsC: bigint,
  codes: bigint,
  hz: bigint,
): { grace: bigint; free: bigint } {
  const half = ttl / 2n;
  let g = clsC & M8;
  let fg = (clsC >> 8n) & M8;
  if (codes !== 0n) {
    g = (codes & 0x3ffn) - 1n;
    fg = (codes >> 10n) - 1n;
    hz = 0n;
  } else {
    if (g === 0n) g = GRACE_S;
    if (fg === 0n) fg = FGRACE_S;
  }
  const grace = g < half ? g : half;
  let free = flagged ? (fg < half ? fg : half) : grace;
  if (hz !== 0n) {
    const hh = hz < half ? hz : half;
    if (hh > free) free = hh;
    if (free < grace) free = grace;
  }
  return { grace, free };
}

/** `ImpactFloorLib.ageFrom`: the floor's age origin, obs + the stale free window (D-068 (4)). */
export function floorAgeFrom(
  obs: bigint,
  ttl: bigint,
  flagged: boolean,
  clsC: bigint,
  codes: bigint,
  hz: bigint,
): bigint {
  return obs + staleThresholds(ttl, flagged, clsC, codes, hz).free;
}

/**
 * `ImpactFloorLib._bump`: the swap bump added to `adj` and the AL to store with tD = now. kB = 0:
 * no bump, AL 0. Armed at tA = tD − (AL − 1) (pre-write C3), dt = now − tA (0 if the clock reads
 * earlier): dt < SW pays ⌈mark·kB·disp·(SW − dt) / (SW·20·1e6)⌉ (unless `coop`) and carries the
 * arm (AL = dt + 1); `dAbs` = |D'| (the leg's carried displacement after this swap) ≥ UA re-arms
 * (AL = 1), so split slices across pairs and senders add up while opposite flow nets out. A swap
 * never pays for its own arm; a second swap in the same second pays kB·disp in full.
 */
export function impactBump(
  adj: bigint,
  mark: bigint,
  disp: bigint,
  dAbs: bigint,
  p: bigint,
  c3: bigint,
  coop: boolean,
  now: bigint,
): { adj: bigint; al: bigint } {
  const kb = (p >> P_SB) & M8;
  if (kb === 0n) return { adj, al: 0n };
  let out = adj;
  const sw = (p >> P_SW) & M8;
  const a = (c3 >> C3_IMP_AL) & M8;
  const t = (c3 >> C3_IMP_TD) & M32;
  let al = 0n;
  if (a !== 0n && t + 1n >= a) {
    const ta = t + 1n - a;
    const dt = now > ta ? now - ta : 0n;
    if (dt < sw) {
      if (!coop) {
        const num = mark * kb * disp * (sw - dt);
        const den = sw * KB_DEN * IMPACT_Q;
        out += num / den + (num % den === 0n ? 0n : 1n);
      }
      al = dt + 1n;
    }
  }
  if (dAbs >= ((p >> P_UA) & M16)) al = 1n;
  return { adj: out, al };
}

/**
 * The swap bump a public swap on the leg would pay now, in px units (size-free, before the MAXD
 * cap): 0 on a disarmed leg (A = 0), kB = 0, no arm or an expired one. `c3` = the leg's live C3,
 * `disp` = its disp_live (`impactDisp`).
 */
export function swapBumpAdj(mark: bigint, c3: bigint, now: bigint, disp: bigint): bigint {
  const p = (c3 >> C3_IMP_P) & M96;
  if ((p & M16) === 0n) return 0n;
  return impactBump(0n, mark, disp, 0n, p, c3, false, now).adj;
}

/**
 * `ImpactFloorLib.step`: one armed leg's floor and swap bump on `px` (the edge price after the v14
 * clamp) and the C3 word after it. Unchanged (px, c3) when disarmed (A = 0), on vol 0 or when u
 * floors to 0 (such a swap neither pays the bump nor arms it). `ageFrom` = the second the age term
 * starts counting (D-068 (4), `floorAgeFrom`: the mark's observation second plus its stale free
 * window; ≥ `now` for an INTERNAL leg), so g10 = 10 + LAM·min(age past the free window, CAP); `disp` = the leg's disp_live at this swap (`impactDisp`, the
 * dispersion its curve walk used); `coop` = a CoopArb heal fill (no swap bump, still arms;
 * a quote is a public fill: false); `now` = block.timestamp. Sell: px − adj (≥ 1); buy: px + adj,
 * adj = floor + bump capped at mark·MAXD. D' = clamp(D + s·u, ±Q) (arms on |D'| ≥ UA), tD = now, AL.
 */
export function impactStep(
  px: bigint,
  mark: bigint,
  vol: bigint,
  s0: bigint,
  c3: bigint,
  ageFrom: bigint,
  disp: bigint,
  selling: boolean,
  now: bigint,
  coop = false,
): { px: bigint; c3: bigint } {
  const p = (c3 >> C3_IMP_P) & M96;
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
    const age = ageFrom >= now ? 0n : now - ageFrom;
    const cap = (p >> 24n) & M8;
    const g10 = 10n + ((p >> 16n) & M8) * (age < cap ? age : cap);
    const num = mark * ((p & M16) * g10) * c;
    const den = u * Q4;
    adj = num / den + (num % den === 0n ? 0n : 1n);
  }
  let d1 = (neg ? -m : m) + (selling ? -u : u);
  if (d1 > IMPACT_Q) d1 = IMPACT_Q;
  if (d1 < -IMPACT_Q) d1 = -IMPACT_Q;
  const b = impactBump(adj, mark, disp, d1 < 0n ? -d1 : d1, p, c3, coop, now);
  let tot = b.adj;
  let out = px;
  if (tot !== 0n) {
    const lim = (mark * MAXD) / IMPACT_Q;
    if (tot > lim) tot = lim;
    out = selling ? (px > tot ? px - tot : 1n) : px + tot;
  }
  const mask = (M24 << C3_IMP_D) | (M32 << C3_IMP_TD) | (M8 << C3_IMP_AL);
  const c3n =
    (c3 & ~mask) |
    ((BigInt.asUintN(24, d1) & M24) << C3_IMP_D) |
    ((now & M32) << C3_IMP_TD) |
    (b.al << C3_IMP_AL);
  return { px: out, c3: c3n };
}

/** The edge's output at a (floored) price, as RefPricingLib `_priceEdgeHop` books it at lift 1:
 *  sell `amountIn·px / 1e18`, buy `amountIn·1e18 / px`. */
export function impactEdgeOut(amountIn: bigint, px: bigint, selling: boolean): bigint {
  const wad = 10n ** 18n;
  return selling ? (amountIn * px) / wad : (amountIn * wad) / px;
}
