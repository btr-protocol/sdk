/**
 * v15 push-armed MEV toll bump: bigint mirror of dex-evm `TollBumpLib` (feat/v15-rc). The pool
 * charges it inside the coverage toll (`SwapKernel._toll`) on top of `CovLib.swapToll`, in units
 * of `gross` (the out side before toll and fee), rounded up, so a quote adds `bumpToll(..)` to the
 * coverage toll and caps the sum at gross the way `covSwapToll` does.
 *
 * State (`Pool.bumpState()` / storage, read at one block with `readBumpState`):
 *   at      S_BUMP_AT (507): at1 u40 | at0 u40 << 40 | trigger table << 80
 *   lanes   S_BUMP_LANES (508): moved1 u64 | up1 u64 << 64 | moved0 u64 << 128 | up0 u64 << 192
 *   entries S_CLS_E (509): 8 × 32-bit entries (bumpBps u12 | decaySecs u8 << 12 | kTrig u8 << 20)
 *   laneCls S_LANE_CLS (16): 3-bit class per lane
 */

const BPS = 10_000n;
const M40 = (1n << 40n) - 1n;
const M128 = (1n << 128n) - 1n;
const INTERNAL_BIT = 64;
/** u8 decay field width: no bump outlives at1 + 255 s. */
const DECAY_MASK = 0xffn;

export interface BumpState {
  at: bigint;
  lanes: bigint;
  entries: bigint;
  laneCls: bigint;
}

/** One endpoint as the bump reads it: `oracleBits` (KEY @27), `covBits` (KEY @87), the book. */
export interface BumpLeg {
  oracleBits: number;
  covBits: number;
  reserves: bigint;
  liabilities: bigint;
}

export const bumpOf = (p: bigint): bigint => p & 0xfffn;
export const decayOf = (p: bigint): bigint => (p >> 12n) & 0xffn;
export const kTrigOf = (p: bigint): bigint => (p >> 20n) & 0xffn;

/** `TollBumpLib.entryOf`: class `kc`'s entry, or the pool default (entry 0) when unset. */
export function entryOf(e: bigint, kc: number): bigint {
  let p = kc !== 0 ? (e >> BigInt(32 * kc)) & 0xffffffffn : 0n;
  if (p === 0n) p = e & 0xffffffffn;
  return p;
}

/** `TollBumpLib.bumpBpsAt`: linear decay to 0 at armedAt + decaySecs; a future stamp reads full. */
export function bumpBpsAt(
  armedAt: bigint,
  decaySecs: bigint,
  bumpBps: bigint,
  now: bigint,
): bigint {
  if (armedAt === 0n || decaySecs === 0n || bumpBps === 0n) return 0n;
  if (now <= armedAt) return bumpBps;
  const end = armedAt + decaySecs;
  if (now >= end) return 0n;
  return (bumpBps * (end - now)) / decaySecs;
}

/** `TollBumpLib.tollOf`: ceil(gross·bps / 1e4). */
export const tollOf = (gross: bigint, bps: bigint): bigint =>
  bps !== 0n ? (gross * bps + BPS - 1n) / BPS : 0n;

/** `TollBumpLib.legBump`: one endpoint's bump (bps, 0 = not charged) and its healing room. */
export function legBump(
  st: BumpState,
  leg: BumpLeg,
  out: boolean,
  now: bigint,
): { b: bigint; room: bigint } {
  const ob = leg.oracleBits;
  if ((ob & INTERNAL_BIT) !== 0) return { b: 0n, room: 0n };
  const l = BigInt(ob & 63);
  let a = st.at;
  let g = 0n;
  if (((st.lanes >> l) & 1n) === 0n) {
    if (((st.lanes >> (128n + l)) & 1n) === 0n) return { b: 0n, room: 0n };
    g = 128n;
    a >>= 40n;
  }
  if ((((st.lanes >> (64n + g + l)) & 1n) === 1n) !== out) return { b: 0n, room: 0n };
  const p = entryOf(st.entries, Number((st.laneCls >> (3n * l)) & 7n));
  const b = bumpBpsAt(a & M40, decayOf(p), bumpOf(p), now);
  if (b === 0n) return { b: 0n, room: 0n };
  const tw = 2000n + BigInt((leg.covBits >>> 6) & 63);
  const r = (leg.reserves & M128) * 2000n;
  const c = tw * leg.liabilities;
  let room = 0n;
  if (out ? r > c : r < c) room = (out ? r - c : c - r) / tw;
  return { b, room };
}

/**
 * `TollBumpLib.bumpToll`: the bump a swap, liability swap or cross exit pays, in `gross` units.
 * 0 unless an endpoint's lane was armed by a push inside its decay, charged only along the move;
 * the healing room of each endpoint is exempt. `amountIn` 0 = no in-leg exemption (LP path).
 */
export function bumpToll(
  st: BumpState,
  gross: bigint,
  amountIn: bigint,
  inLeg: BumpLeg,
  outLeg: BumpLeg,
  now: bigint,
): bigint {
  if (st.at === 0n || now > (st.at & M40) + DECAY_MASK) return 0n;
  let amt = 0n;
  const o = legBump(st, outLeg, true, now);
  if (gross > o.room) amt = tollOf(gross - o.room, o.b);
  const i = legBump(st, inLeg, false, now);
  if (i.b !== 0n) {
    let q = gross;
    if (i.room !== 0n && amountIn !== 0n)
      q = amountIn > i.room ? (gross * (amountIn - i.room)) / amountIn : 0n;
    amt += tollOf(q, i.b);
  }
  return amt;
}
