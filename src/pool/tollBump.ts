/**
 * v15 push-armed MEV toll bump: bigint mirror of dex-evm `TollBumpLib` (feat/v15-rc with the
 * O(1) lanes 64..127; D-066 + D-068). The pool charges it inside the coverage toll (`SwapKernel._toll`) on top of
 * `CovLib.swapToll`, in units of `gross` (the out side before toll and fee), rounded up, so a quote
 * adds `bumpToll(..)` to the coverage toll and caps the sum at gross the way `covSwapToll` does.
 *
 * Law (D-068): a push moving a lane by mv (pbps) over dt 250 ms ticks arms it iff
 * mv²·720000 ≥ kTrig²·σ²·dt (`trips`); a swap along the armed move then pays kBp/10 · σ of gross per
 * charged endpoint (σ = the lane's at the swap, floored at its class minSigma; ≤ `MAX_RATE`),
 * decaying linearly to 0 over decaySecs. No healer exemption (D-066): a coverage-healing trade along
 * the move pays the whole bump (healing stays exempt from the coverage toll only).
 *
 * State (`Pool.bumpState()` / storage, read at one block with `readBumpState`):
 *   at      S_BUMP_AT (507): at1 u40 | at0 u40 << 40 | trigger table << 80
 *   lanes   S_BUMP_LANES (508): moved1 u64 | up1 u64 << 64 | moved0 u64 << 128 | up0 u64 << 192
 *   entries S_CLS_E (509): 8 × 32-bit entries (kBp u12 σ tenths | decaySecs u8 << 12 | kTrig u8 << 20)
 *   laneCls S_LANE_CLS (16): 3-bit class per lane
 *   lanesHi S_BUMP_LANES_HI, laneClsHi S_LANE_CLS_HI (17): the same shapes for lanes 64..127
 */

/** Rate unit: kBp (σ tenths) × σ (pbps) = 1e-7 of gross. */
export const RATE = 10_000_000n;
const M40 = (1n << 40n) - 1n;
const INTERNAL_BIT = 64;
const KBP_MASK = 0xfffn;
/** u8 decay field width: no bump outlives at1 + 255 s. */
const DECAY_MASK = 0xffn;
/** One endpoint's rate ceiling (`TollBumpLib.MAX_RATE`): 4095 bps of gross. */
export const MAX_RATE = KBP_MASK * 1000n;

export interface BumpState {
  at: bigint;
  lanes: bigint;
  entries: bigint;
  laneCls: bigint;
  /** Lanes 64..127 (absent = 0: no hi lane armed). */
  lanesHi?: bigint;
  laneClsHi?: bigint;
}

/** One endpoint as the bump reads it: `oracleBits` (KEY @27) and its lane's σ (pbps) as the pool
 *  prices it (`decodeStoreWord(..).primary.sigmaPbps`: stored σ code floored at the class
 *  minSigma; 0 for an empty lane). σ is read only on a charged endpoint. */
export interface BumpLeg {
  oracleBits: number;
  /** The leg's lane (`LayoutV14Lib.laneOfKey`: oracleBits & 63 | KEY hi bit << 6, 0..127); absent =
   *  oracleBits & 63 (lanes below 64, every v14 lane). */
  lane?: number;
  sigmaPbps: bigint;
}

export const kBpOf = (p: bigint): bigint => p & KBP_MASK;
export const decayOf = (p: bigint): bigint => (p >> 12n) & 0xffn;
export const kTrigOf = (p: bigint): bigint => (p >> 20n) & 0xffn;

/** `TollBumpLib.packBump(kBp, decaySecs, kTrig)`, fields masked to width. */
export const packBump = (kBp: bigint, decaySecs: bigint, kTrig: bigint): bigint =>
  (kBp & KBP_MASK) | ((decaySecs & 0xffn) << 12n) | ((kTrig & 0xffn) << 20n);

/** `TollBumpLib.trips`: the D-068 push trigger, squares only. `mv`, `s` in pbps, `dt` in 250 ms
 *  ticks, `kTrig` in σ tenths. */
export const trips = (mv: bigint, s: bigint, dt: bigint, kTrig: bigint): boolean =>
  mv !== 0n && mv * mv * 720_000n >= kTrig * kTrig * s * s * dt;

/** `TollBumpLib.entryOf`: class `kc`'s entry, or the pool default (entry 0) when unset. */
export function entryOf(e: bigint, kc: number): bigint {
  let p = kc !== 0 ? (e >> BigInt(32 * kc)) & 0xffffffffn : 0n;
  if (p === 0n) p = e & 0xffffffffn;
  return p;
}

/** `TollBumpLib.rateAt`: linear decay to 0 at armedAt + decaySecs; a future stamp reads full. */
export function rateAt(armedAt: bigint, decaySecs: bigint, r: bigint, now: bigint): bigint {
  if (armedAt === 0n || decaySecs === 0n || r === 0n) return 0n;
  if (now <= armedAt) return r;
  const end = armedAt + decaySecs;
  if (now >= end) return 0n;
  return (r * (end - now)) / decaySecs;
}

/** `TollBumpLib.tollOf`: ceil(gross·r / 1e7). */
export const tollOf = (gross: bigint, r: bigint): bigint =>
  r !== 0n ? (gross * r + RATE - 1n) / RATE : 0n;

/** `TollBumpLib.legBump`: one endpoint's rate (1e-7 of gross, 0 = not charged). */
export function legBump(st: BumpState, leg: BumpLeg, out: boolean, now: bigint): bigint {
  const ob = leg.oracleBits;
  if ((ob & INTERNAL_BIT) !== 0) return 0n;
  const lane = leg.lane ?? ob & 63;
  // a lane >= 64 reads BUMP_LANES_HI and LANE_CLS_HI (same stamps, same shapes)
  const hi = lane >= 64;
  const m = hi ? (st.lanesHi ?? 0n) : st.lanes;
  const lc = hi ? (st.laneClsHi ?? 0n) : st.laneCls;
  const l = BigInt(hi ? lane - 64 : lane);
  let a = st.at;
  let g = 0n;
  if (((m >> l) & 1n) === 0n) {
    if (((m >> (128n + l)) & 1n) === 0n) return 0n;
    g = 128n;
    a >>= 40n;
  }
  if ((((m >> (64n + g + l)) & 1n) === 1n) !== out) return 0n;
  const p = entryOf(st.entries, Number((lc >> (3n * l)) & 7n));
  let r = kBpOf(p) * leg.sigmaPbps;
  if (r > MAX_RATE) r = MAX_RATE;
  return rateAt(a & M40, decayOf(p), r, now);
}

/**
 * `TollBumpLib.bumpToll`: the bump a swap, liability swap or cross exit pays, in `gross` units.
 * 0 unless an endpoint's lane was armed by a push inside its decay, charged only along the move
 * (out leg after an up move, in leg after a down move); no healer exemption (D-066).
 */
export function bumpToll(
  st: BumpState,
  gross: bigint,
  inLeg: BumpLeg,
  outLeg: BumpLeg,
  now: bigint,
): bigint {
  if (st.at === 0n || now > (st.at & M40) + DECAY_MASK) return 0n;
  return (
    tollOf(gross, legBump(st, outLeg, true, now)) + tollOf(gross, legBump(st, inLeg, false, now))
  );
}
