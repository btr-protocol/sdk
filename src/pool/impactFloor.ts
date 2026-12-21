/**
 * v15 impact floor + follow-on toll: bigint mirror of dex-evm `ImpactFloorLib.stepTx` (feat/v15-rc
 * with the D-079 paid arm, dex-evm#21), the law the pool applies on an armed leg's clamped edge
 * price in both `getSwapQuote` (RefPricingLib `_impact`) and the swap (`ColdRef.impactV15`), so
 * quote == fill. `impactFloor.test.ts` replays the contract's vectors (px' and C3') exactly. All
 * values are bigint; `/` floors; rounding is pro-pool as on chain.
 *
 * C3 (cold record word 3): D i24 @88 | tD u32 @112 | params u104 @144 (A u16 | LAM u8 | CAP u8 |
 * H u8 | DZ u24 | KB u8 | SW u8 | UA u16 | UD u8) | AL u8 @248 (the block stamp of the leg's live
 * arm: block.number % 255 + 1, 0 = none). C0 @176 holds the leg's size this block U (`armSum`).
 * `Pool.impactOf(token)` returns C3 >> 88 | U u32 << 168 (2^-10 ppm, A-2513) | CA u8 << 200 |
 * CM u11 << 208 (`decodeImpactOf`). A v14 pool owns none of
 * these bits (`LegV14.impactC3` masks them), so the law is a no-op there.
 *
 * Follow-on toll (D-077, D-079): a fill arms its leg when the leg's size this block U (every fill,
 * every tx, this one included) pays for the arm, 20·U ≥ KB·UA·amp(|D'|) with U ≥ UA; every later
 * public swap on the leg from that block on pays ⌈mark·KB·s·min(SW − dt, SW − 1)·amp(m) /
 * ((SW − 1)·20e6)⌉ on top of the floor (dt = blocks since the arm, s = the edge's live dispersion +
 * the leg's KEY minFee in pbps, amp = 1 + min(m, 3·UDk)/UDk, UDk = UD·1000, m = decayed |D|). A
 * coop fill pays none and still arms. Any vol > 0 pays a live arm's toll (A-2513): U counts 2^-SUB
 * ppm and a fill's u is the ppm it takes U across (never rounded up), so sub-ppm slices sum to the
 * merged swap; a u = 0 fill writes no D, tD or AL. A later hop of the tx that armed the leg pays none
 * (`ownArm`, transient: a quote is a fresh public tx and never has it).
 */

export const IMPACT_Q = 1_000_000n;
const Q4 = 10n ** 24n;
const Q3 = 10n ** 18n;
/** `PoolConstantsLib.MAX_DISPERSION_PBPS`: the floor + toll never move px by more than 90% of mark. */
const MAXD = 900_000n;
const BPS = 10_000n;
const M8 = 0xffn;
const M16 = 0xffffn;
const M24 = 0xffffffn;
const M32 = 0xffffffffn;
const M104 = (1n << 104n) - 1n;
const M128 = (1n << 128n) - 1n;

/** C3 bit offsets (`LayoutV14Lib.C3_IMP_*`). */
export const C3_IMP_D = 88n;
export const C3_IMP_TD = 112n;
export const C3_IMP_P = 144n;
export const C3_IMP_AL = 248n;
/** Param field offsets inside the u104 (`ImpactFloorLib.P_*`). */
const P_KB = 64n;
const P_SW = 72n;
const P_UA = 80n;
const P_UD = 96n;
/** `ImpactFloorLib.AL_TTL`: AL is read only while tD is this fresh (s): < 255 blocks, no wrap. */
const AL_TTL = 15n;
/** `ImpactFloorLib.SUB`: the block's size U counts 2^-SUB ppm (A-2513). */
export const IMPACT_SUB = 10n;
/** `ImpactFloorLib.DK`: a fill grows the carried one-sided |D| arm while U ≥ |D'|/DK (A-2202). */
const DK = 16n;
/** Toll denominator: KB twentieths × pbps. */
const TOLL_DEN = 20_000_000n;
/** `ImpactFloorLib.MAX_KB`: the u8 field (KB/20 ≤ 12.75·s). */
export const IMPACT_MAX_KB = 255;

export interface ImpactParams {
  /** ×10 pbps: floor A·g10 pbps at u = Q; 0 = disarmed (the toll with it). */
  a: number;
  /** Staleness slope, 0.1/s. */
  lam: number;
  /** Staleness cap, s. */
  cap: number;
  /** Half-life of D, s (0 = no memory). */
  h: number;
  /** Dead zone, ppm of max(R, L). */
  dz: number;
  /** Follow-on toll scale KB, twentieths of s (0 = toll off, then SW = 0). */
  kb: number;
  /** Toll window, blocks (2..16 while KB > 0). */
  sw: number;
  /** Arming level, ppm of max(R, L), on the leg's size this block U. */
  ua: number;
  /** Toll amp scale, ×1000 ppm of |D| (0 = amp off). */
  ud: number;
}

/** `ImpactFloorLib.params`: the u104 params of a C3 word. */
export const impactParamsWord = (c3: bigint): bigint => (c3 >> C3_IMP_P) & M104;

/** The leg's params as stored in C3 (A..DZ, then KB/SW/UA/UD). */
export function impactParams(c3: bigint): ImpactParams {
  const p = impactParamsWord(c3);
  return {
    a: Number(p & M16),
    lam: Number((p >> 16n) & M8),
    cap: Number((p >> 24n) & M8),
    h: Number((p >> 32n) & M8),
    dz: Number((p >> 40n) & M24),
    kb: Number((p >> P_KB) & M8),
    sw: Number((p >> P_SW) & M8),
    ua: Number((p >> P_UA) & M16),
    ud: Number((p >> P_UD) & M8),
  };
}

/** `IPool.impactOf(token).c3` decoded: the leg's C3 word (bits 88..255; the low 88 bits, which
 *  `impactOf` does not return, read 0), its size this block U (`armSum`, 2^-SUB ppm: the `acc` of
 *  `impactStep`), valid only in the block the view was read at (0 in any later one), CA (1 + blocks
 *  since the leg's lane class last armed; 0 = none) and CM (that arm's |D'| / 500). */
export function decodeImpactOf(w: bigint): { c3: bigint; armSum: bigint; ca: bigint; cm: bigint } {
  return {
    c3: (w & ((1n << 168n) - 1n)) << C3_IMP_D,
    armSum: (w >> 168n) & M32,
    ca: (w >> 200n) & M8,
    cm: (w >> 208n) & 0x7ffn,
  };
}

/** The `ca` input of `impactStep` from `decodeImpactOf`'s CA/CM, `blocks` after the read: CA − 1
 *  plus `blocks` (255 for none or past 254) | 500·CM << 8 (0 with 255). */
export function impactClsAge(ca: bigint, cm: bigint, blocks = 0n): bigint {
  if (ca === 0n) return 255n;
  const a = ca - 1n + blocks;
  return a >= 255n ? 255n : a | ((500n * cm) << 8n);
}

/** `ImpactFloorLib.size`: u = min(vol·Q / max(R, L), Q) in 2^-SUB ppm (rounded down); Q on an
 *  empty book. `s0` = R | L << 128. */
export function impactSize(vol: bigint, s0: bigint): bigint {
  const r = s0 & M128;
  const l = s0 >> 128n;
  const n = l > r ? l : r;
  return vol >= n ? IMPACT_Q << IMPACT_SUB : ((vol * IMPACT_Q) << IMPACT_SUB) / n;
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
  let h = hz;
  let g = clsC & M8;
  let fg = (clsC >> 8n) & M8;
  if (codes !== 0n) {
    g = (codes & 0x3ffn) - 1n;
    fg = (codes >> 10n) - 1n;
    h = 0n;
  } else {
    if (g === 0n) g = GRACE_S;
    if (fg === 0n) fg = FGRACE_S;
  }
  const grace = g < half ? g : half;
  let free = flagged ? (fg < half ? fg : half) : grace;
  if (h !== 0n) {
    const hh = h < half ? h : half;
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

/** `ImpactFloorLib.armAge`: blocks since the leg's live arm and SW; dt = SW when none is live (AL 0,
 *  tD older than AL_TTL s, or dt ≥ SW). `p` = the leg's params, `bn` = block.number. */
export function impactArmAge(
  c3: bigint,
  p: bigint,
  now: bigint,
  bn: bigint,
): { dt: bigint; sw: bigint } {
  const sw = (p >> P_SW) & M8;
  let dt = sw;
  const a = (c3 >> C3_IMP_AL) & M8;
  if (a !== 0n && now <= ((c3 >> C3_IMP_TD) & M32) + AL_TTL) {
    const x = ((bn % 255n) + 256n - a) % 255n;
    if (x < sw) dt = x;
  }
  return { dt, sw };
}

/** The D-079 paid arm (`stepTx`): v = |D'| when the fill grows the carried one-sided |D| (m ≠ 0,
 *  same side) past `acc` while acc·DK ≥ |D'| (A-2202/A-2234), else `acc` (the leg's size this block
 *  in ppm, this fill included); `u` = this fill's ppm; arms iff u ≠ 0 (A-2513), v ≥ UA and 20·v ≥ KB·UA·amp(|D'|)
 *  (amp = (UDk + min(|D'|, 3·UDk)) / UDk; 1 when UD = 0). `grows` = m ≠ 0 && neg == selling. */
export function impactPaidArm(
  acc: bigint,
  d1Abs: bigint,
  p: bigint,
  u: bigint,
  grows: boolean,
): boolean {
  const ua = (p >> P_UA) & M16;
  const v = grows && d1Abs > acc && acc * DK >= d1Abs ? d1Abs : acc;
  if (u === 0n || v < ua) return false;
  let a = 20n * v;
  let n = ((p >> P_KB) & M8) * ua;
  const ud = ((p >> P_UD) & M8) * 1000n;
  if (ud !== 0n) {
    a *= ud;
    n *= ud + (d1Abs < 3n * ud ? d1Abs : 3n * ud);
  }
  return a >= n;
}

/**
 * `ImpactFloorLib._bump`: the follow-on toll added to `adj` and the AL to store. KB = 0: no toll,
 * AL 0. A live arm (dt < SW) charges ⌈mark·KB·s·(dt = 0 ? SW − 1 : SW − dt)·amp(m) /
 * ((SW − 1)·20e6)⌉ unless `coop`, and carries its stamp; `arm` (`impactPaidArm`) re-stamps this
 * block. `m` = the decayed |D| before this swap, `s` = the toll scale (pbps). `ca` (`impactClsAge`,
 * 255 = none): a younger lane-class sister arm (A-2203) charges as the leg's own at max(m, its |D'|).
 */
export function impactBump(
  adj: bigint,
  mark: bigint,
  s: bigint,
  m: bigint,
  arm: boolean,
  p: bigint,
  c3: bigint,
  coop: boolean,
  now: bigint,
  bn: bigint,
  ca = 255n,
): { adj: bigint; al: bigint } {
  const kb = (p >> P_KB) & M8;
  if (kb === 0n) return { adj, al: 0n };
  let out = adj;
  let al = 0n;
  let { dt, sw } = impactArmAge(c3, p, now, bn);
  if (dt < sw) al = (c3 >> C3_IMP_AL) & M8;
  if ((ca & M8) < dt) {
    dt = ca & M8;
    if (ca >> 8n > m) m = ca >> 8n;
  }
  if (dt < sw) {
    if (!coop) {
      let num = mark * kb * s * (dt === 0n ? sw - 1n : sw - dt);
      let den = (sw - 1n) * TOLL_DEN;
      const ud = ((p >> P_UD) & M8) * 1000n;
      if (ud !== 0n) {
        num *= ud + (m < 3n * ud ? m : 3n * ud);
        den *= ud;
      }
      out += num / den + (num % den === 0n ? 0n : 1n);
    }
  }
  if (arm) al = (bn % 255n) + 1n;
  return { adj: out, al };
}

/**
 * The follow-on toll a public swap on the leg pays at block `bn` / time `now`, in px units
 * (size-free, before the MAXD cap): 0 on a disarmed leg (A = 0), KB = 0, or no live arm. `c3` = the
 * leg's live C3, `s` = its toll scale (`impactDisp(..) + minFeePbps`).
 */
export function swapBumpAdj(
  mark: bigint,
  c3: bigint,
  now: bigint,
  bn: bigint,
  s: bigint,
  ca = 255n,
): bigint {
  const p = impactParamsWord(c3);
  if ((p & M16) === 0n) return 0n;
  const { m } = impactDecayed(c3, now);
  return impactBump(0n, mark, s, m, false, p, c3, false, now, bn, ca).adj;
}

/**
 * `ImpactFloorLib.stepTx`: one armed leg's floor and follow-on toll on `px` (the edge price after
 * the v14 clamp), the C3 word after it and the leg's size this block after it. Unchanged when
 * disarmed (A = 0) or on vol 0; a fill whose u is 0 (U crosses no ppm) pays a live arm's toll, adds
 * to U and leaves C3 (A-2513).
 * `ageFrom` = the second the age term starts counting (D-068 (4), `floorAgeFrom`; ≥ `now` for an
 * INTERNAL leg), so g10 = 10 + LAM·min(age past the free window, CAP); `s` = the toll scale (the
 * edge's live dispersion + the leg's KEY minFee, pbps); `now` = block.timestamp, `bn` =
 * block.number; `coop` = a CoopArb heal (no toll, still arms; a quote is a public fill: false);
 * `acc` = the leg's size this block before this fill (`decodeImpactOf(..).armSum` when pricing in
 * the block the view was read at, else 0; 2^-SUB ppm, returned likewise); `ca` = `impactClsAge`
 * (255 = no sister arm). Sell: px − adj (≥ 1); buy: px + adj, adj = floor +
 * toll capped at mark·MAXD. D' = clamp(D + s·u, ±Q), tD = now, AL per `impactBump`.
 */
export function impactStep(
  px: bigint,
  mark: bigint,
  vol: bigint,
  s0: bigint,
  c3: bigint,
  ageFrom: bigint,
  s: bigint,
  selling: boolean,
  now: bigint,
  bn: bigint,
  coop = false,
  acc = 0n,
  ca = 255n,
): { px: bigint; c3: bigint; acc: bigint } {
  const p = impactParamsWord(c3);
  if ((p & M16) === 0n || vol === 0n) return { px, c3, acc };
  const a1 = acc + impactSize(vol, s0);
  const u = (a1 >> IMPACT_SUB) - (acc >> IMPACT_SUB);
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
  const arm = impactPaidArm(
    a1 >> IMPACT_SUB,
    d1 < 0n ? -d1 : d1,
    p,
    u,
    m !== 0n && neg === selling,
  );
  const b = impactBump(adj, mark, s, m, arm, p, c3, coop, now, bn, ca);
  let tot = b.adj;
  let out = px;
  if (tot !== 0n) {
    const lim = (mark * MAXD) / IMPACT_Q;
    if (tot > lim) tot = lim;
    out = selling ? (px > tot ? px - tot : 1n) : px + tot;
  }
  if (u === 0n) return { px: out, c3, acc: a1 };
  const mask = (M24 << C3_IMP_D) | (M32 << C3_IMP_TD) | (M8 << C3_IMP_AL);
  const c3n =
    (c3 & ~mask) |
    ((BigInt.asUintN(24, d1) & M24) << C3_IMP_D) |
    ((now & M32) << C3_IMP_TD) |
    (b.al << C3_IMP_AL);
  return { px: out, c3: c3n, acc: a1 };
}

/** The edge's output at a (floored) price, as RefPricingLib `_priceEdgeHop` books it at lift 1:
 *  sell `amountIn·px / 1e18`, buy `amountIn·1e18 / px`. */
export function impactEdgeOut(amountIn: bigint, px: bigint, selling: boolean): bigint {
  const wad = 10n ** 18n;
  return selling ? (amountIn * px) / wad : (amountIn * wad) / px;
}
