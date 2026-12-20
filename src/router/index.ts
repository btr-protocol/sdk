// Swap execution builder: a quoted plan → the ordered calls that execute it.
//
// TWO PATHS, ONE PLAN. The direct path sends the plan as plain `approve` + `Pool.swap` calls from
// the user's own account, batched atomically via EIP-5792 `wallet_sendCalls` where the wallet
// supports it and sequentially where it does not. It is the default for a single-pool route: one
// `Pool.swap`, 37.4k gas under the same swap through `Router` (BSC fork: 224.4k vs 261.8k), and it
// needs no Router on the chain. The on-chain `Router` (bottom of this file) is for a route across
// pools: one transaction, all-or-nothing, one approval per input token, where N direct calls can
// strand the user holding an intermediate asset when a later call reverts.
//
// Neither path SELECTS a route. The backend quoter does that; this module only encodes its answer.
//
// Multicall3 cannot execute the direct path: `Pool.swap` pulls tokenIn from `msg.sender`, which
// under `Multicall3.aggregate3` is the Multicall3 contract (no funds, no allowance) → revert. The
// calls must originate from the user account. `Router` is not subject to this: it holds the pull
// itself, which is the point of deploying it.
import {
  approveCallData,
  depositCallData,
  routerSwapCallData,
  swapLiabilityCallData,
  swapQeCallData,
  unwrapCallData,
  withdrawCallData,
  withdrawToCallData,
  wrapCallData,
} from '../calldata.js';
import type { TxCall } from '../eth/send.js';
import type { Address } from '../eth/types.js';
import { sendDeadline } from '../pool/index.js';
import { toUnits } from '../utils/format.js';
import { applySlip } from '../utils/maths.js';
import { type SwapPlan, assertSlip } from './route.js';

/** One executable swap leg. For a split, pass several (parallel, each funded from the user's tokenIn).
 *  For a cross-pool 2-hop the caller passes two legs where leg2.amountIn is set conservatively to
 *  leg1.minOut (the exact bridged amount isn't known until leg1 executes; the small remainder stays
 *  with the user). */
export interface ExecLeg {
  pool: Address; // pool clone that runs this swap
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  minOut: bigint; // per-leg slippage floor
  /** Quoted output in base units — display only; the floor is `minOut`. */
  quotedOut: bigint;
  /** tokenIn is the chain's wrapped native and the user pays the gas token. The direct path sends
   *  the pool `SC.NATIVE` with `value = amountIn` (the pool wraps it); the Router path prepends a wrap. */
  wrapIn?: boolean;
  /** tokenOut is the chain's wrapped native and the user wants the gas token. The direct path asks
   *  the pool for `SC.NATIVE` (it unwraps and pays `recipient` the full output); the Router path
   *  appends an unwrap. */
  unwrapOut?: boolean;
  /** This leg is funded by the PRECEDING leg's output (a cross part's second hop): its `amountIn`
   *  is the previous leg's `minOut`, so a changed floor for the previous leg must re-chain this
   *  one. */
  chained?: boolean;
}

type ExecCall = Required<TxCall>;

export interface BuildOpts {
  recipient: Address; // where tokenOut lands (usually the user)
  /** Return false to SKIP a token→pool approval (e.g. cached allowance already covers it). Called once
   *  per unique (tokenIn, pool). Default: emit an approval for every non-native leg that needs one. */
  needsApproval?: (tokenIn: Address, pool: Address, amountIn: bigint) => boolean;
  /** The spender's current allowance when the caller read it. A nonzero allowance below the new
   *  amount gets `approve(spender, 0)` first: USDT-style tokens revert nonzero -> nonzero. */
  allowance?: (token: Address, spender: Address) => bigint | undefined;
  /** When true, approve max uint256 (reuse forever). When false/omitted (default), approve only the
   *  exact Σ amountIn for that (token, pool): standard exact-amount approve + swap. */
  approveMax?: boolean;
  /** Unix-seconds swap expiry; defaults to now + 600s. Capped at MAX_DEADLINE_S past chain time. */
  deadline?: bigint;
  /** Chain's wrapped-native (WETH9) address. Required as soon as any leg sets wrapIn/unwrapOut. */
  wrappedNative?: Address;
  /** The account these calls are sent FROM.
   *
   *  A chained plan needs it (the next swap pulls from `msg.sender`), and so does a Router-path
   *  unwrap: `Router.swap` pays the wrapped native to `recipient`, while `WNATIVE.withdraw` burns
   *  from `msg.sender`. With `recipient !== sender` the wrapped output lands with the recipient and
   *  the withdraw either reverts or silently spends the SENDER's own prior balance. With no sender
   *  there is nothing to compare `recipient` against, so the build refuses rather than assume the two
   *  are the same account. The direct path's native output needs none: the pool pays `recipient`. */
  sender?: Address;
}

const MAX_UINT256 = (1n << 256n) - 1n;

/** Scale an amount by the server's own `tol_pbps`, floor division. The only tolerance the builder
 *  applies to a server-floored plan: it never picks one itself. */
function applyTolPbps(amount: bigint, tolPbps: number): bigint {
  return (amount * (1_000_000n - BigInt(tolPbps))) / 1_000_000n;
}

/**
 * Trust boundary for a server-authored floor. `/v1/chain/*` returns `tol_pbps` and `min_out` derived from
 * the same `SwapQuote` as `amount_out`; the ONE formula, for both spread and relative modes, is
 * `min_out = amount_out·(1e6 − tol_pbps)/1e6` (`back/crates/quote/src/slippage.rs`). This checks
 * it rather than trusting it, and throws instead of quietly lowering the floor.
 *
 * The formula alone is only SELF-consistency: the server authors both sides of it, so a triple
 * like `{X, 999000, X/1000}` — legal all the way to the service's own 99.9% ceiling — passes while
 * leaving no floor at all, and the swap is sandwiched for almost the whole amount. `maxTolPbps` is
 * the caller's own tolerance, the one number in the exchange the server did not write, and it
 * bounds the tolerance the caller will encode.
 *
 * Neither check is independent of the server: it authors the quote AND the floor, so a plan's own
 * `quote` cannot vouch for them either. The only independent bound is an on-chain quote of the
 * encoded plan: re-price the exact input and pass the result to {@link floorAgainstChain}. The
 * builders enforce what they can see: in exact-units mode `planToLegs` and `planToRouterPlan` return
 * null unless `amount_out` equals the plan's summed terminal output. The on-chain re-price is the
 * CALLER's, enforced in the SDK's own CLI/MCP `chainLegs` (refused when no chain quote exists);
 * a library caller that skips it encodes a floor only the server vouched for.
 * A zero floor is refused outright: it bounds nothing.
 */
export function assertServerFloor(
  amountOut: bigint,
  tolPbps: number,
  minOut: bigint,
  maxTolPbps: number,
): void {
  if (!(tolPbps <= maxTolPbps)) {
    throw new Error(`server tol_pbps ${tolPbps} exceeds the requested ${maxTolPbps}`);
  }
  if (minOut <= 0n) throw new Error('server floor is zero: nothing bounds the output');
  if (minOut > amountOut) {
    throw new Error(`server floor ${minOut} exceeds amount_out ${amountOut}`);
  }
  const expected = applyTolPbps(amountOut, tolPbps);
  const diff = expected > minOut ? expected - minOut : minOut - expected;
  if (diff > 1n) {
    throw new Error(`server floor ${minOut} != amount_out*(1e6-${tolPbps})/1e6 (=${expected})`);
  }
}

/**
 * The floor to encode after an on-chain re-price of the exact input (`getSwapQuote` /
 * `Router` quote): the served one, lifted to `ceilingPbps` below `chainOut` when it sits lower.
 * A served minimum above what the chain pays would revert and returns null (fail closed). The
 * lifted floor is self-consistent, so {@link assertServerFloor} still holds on it.
 */
export function floorAgainstChain(
  chainOut: bigint,
  floor: { amountOut: bigint; minOut: bigint; tolPbps: number },
  ceilingPbps: number,
): { amountOut: bigint; minOut: bigint; tolPbps: number } | null {
  if (floor.minOut > chainOut) return null;
  const tolPbps = Math.floor(ceilingPbps);
  const lowest = applyTolPbps(chainOut, tolPbps);
  if (floor.minOut >= lowest) return floor;
  return { amountOut: chainOut, minOut: lowest, tolPbps };
}

/** EXACT MODE: every fill of every part carries its wire units. */
const isExactPlan = (parts: SwapPlan['parts']): boolean =>
  parts.length > 0 &&
  parts.every((p) => p.quote.fills.length > 0 && p.quote.fills.every((f) => f.units));

/** A part's terminal output in base units: the wire units when carried, else the f64 amount. */
const terminalOut = (part: SwapPlan['parts'][number], decimals: number): bigint =>
  part.quote.fills.at(-1)?.units?.amountOut ?? toUnits(part.quote.amountOut, decimals);

/** The binding between a server floor and the plan it floors: the floor was derived from the SUM of
 *  the parts' terminal outputs, so a plan quoting anything else is not the one floored. Shared by the
 *  leg and router builders. */
const floorCoversQuote = (quotedTotal: bigint, server: { amountOut: bigint }): boolean =>
  quotedTotal === server.amountOut;

export interface TokenMeta {
  address: Address;
  decimals: number;
}

export interface PlanLegOpts {
  slippageFrac: number; // per-leg slippage floor (0.005 = 0.5%)
  tokenOf: (symbol: string) => TokenMeta | undefined; // route symbols → on-chain meta
  /** Is this pool address one the caller is willing to hand tokens to? REQUIRED, and required to
   *  fail closed: a plan naming any pool this rejects produces NO plan at all.
   *
   *  A pool address is not self-authenticating. `PoolFactory.createPool` is owner-gated, but
   *  nothing stops anyone deploying a contract that looks like a BTR pool outside the factory, and
   *  a quote source that names it gets an `approve` and a `swap` from the user's own account. On
   *  the direct path that approval is granted PER POOL, so one rogue address in one part is a
   *  standing allowance against the user's balance (`approveMax` makes it unbounded).
   *
   *  Feed it `PoolFactory.isOfficialPool`, the factory's asserted-official index, or a set
   *  derived from it. `tokenOf` is the same shape and the same contract: the caller owns the
   *  universe, this module only encodes what the caller already trusts. */
  isOfficialPool: (pool: Address) => boolean;
  /** User pays the gas token: the first leg of every part wraps before it swaps. The plan itself is
   *  always expressed in the WRAPPED symbol, so routing and pricing stay wrap-agnostic (1:1). */
  nativeIn?: boolean;
  /** User wants the gas token back: the last leg of every part unwraps after it swaps. */
  nativeOut?: boolean;
  /** Chain's wrapped-native address, binding the native flags to a token identity. When supplied,
   *  a `nativeIn` plan must enter on this ONE token and a `nativeOut` plan must deliver it;
   *  anything else is no plan. Without it only singularity is checked (the direct path still
   *  binds each leg at build time in `validateLegs`), so callers that know the chain pass it. */
  wrappedNative?: Address;
  /** EXACT input size in base units - the same bigint the caller's balance guard compared against
   *  `balanceOf`, and the amount the wallet is actually asked to part with. Supply it whenever it
   *  is known.
   *
   *  Without it the input leg is rebuilt from `plan.amountIn`, an f64 that cannot hold 18 decimals:
   *  a balance of 31049999999999999999 wei seeds the field as "31.049999999999999999", `parseFloat`
   *  rounds it to 31.05, and `toUnits` hands the pool 31050000000000000000 - ONE WEI above the
   *  balance, so `transferFrom` reverts `TransferFromFailed()` (0x7939f424) on every max-balance
   *  swap. The approval is built from the same inflated sum, so it matches and hides the cause.
   *  Split parts are carved from this bigint and sum back to it EXACTLY. */
  amountInUnits?: bigint;
  /** Server-authored end-to-end floors from `/v1/chain/quote|route`, keyed by lowercase output token.
   *  Each carries the `amount_out` it was derived from, in output base units; the check is
   *  `min_out = amount_out·(1e6 − tol_pbps)/1e6` on that integer ({@link assertServerFloor}), never
   *  on the f64 plan amount. The server vouches for both sides, so the floor is bound to something
   *  it did not author (see {@link bindServerFloor}): in exact-units mode `amount_out` must equal the
   *  plan's Σ terminal output, and `chainOut` (REQUIRED) lifts or refuses it. The floor is END-TO-END: on the leg path it is allocated across the parts
   *  landing the same token, and a chained hop 2 is funded at `leg1Quoted·(1−tol)` with zero margin,
   *  so route cross parts through `planToRouterPlan`. A chained part with no server floor is null:
   *  the SDK never authors a hop-2 floor (`slippageFrac` floors direct legs only). */
  serverFloors?: Record<string, { amountOut: bigint; minOut: bigint; tolPbps: number }>;
  /** On-chain output of the exact input (`getSwapQuote` / Router quote), summed over the parts landing
   *  each output token, keyed by token address (any case). A native-out swap is keyed by the WRAPPED
   *  address, as the plan is. REQUIRED whenever `serverFloors` is set, in any mode (missing: null):
   *  the floor and the plan's units are both server-written. Passed through {@link floorAgainstChain}:
   *  a low floor is lifted to `maxTolPbps` below it, one above it is null. */
  chainOut?: Record<string, bigint>;
  /** Ceiling on the server's `tol_pbps`, in pbps, from the CALLER's own slippage policy. REQUIRED
   *  whenever `serverFloors` is set: {@link assertServerFloor} can only prove the floor agrees
   *  with the server's own `amount_out`, and the widest tolerance the service will author (99.9%)
   *  satisfies that check while flooring nothing. Supply the user's own maximum — for spread mode
   *  derive it with `slippageTolPbps` from `../chain/quote.js`, which applies the 1% absolute
   *  default and the served-spread bound the quote client enforces. */
  maxTolPbps?: number;
  /** The pair the USER asked for, as token addresses (the WRAPPED address on a gas-token side,
   *  as the plan is expressed). Supply both for every swap: every part must enter on `expectedIn`
   *  and deliver `expectedOut`, else NO plan. The plan's legs come off the quote wire, and a part
   *  entering on another token spends the user's raw `amountInUnits` in it (the approval and
   *  `transferFrom` follow the plan, not the form). `tokenOf` resolves only what the plan names. */
  expectedIn?: Address;
  expectedOut?: Address;
}

const sameAddr = (a: Address, b: Address): boolean => a.toLowerCase() === b.toLowerCase();

/** A part's first input and last output against the caller's pair: true when unbound or matching. */
function boundEnds(tin: Address, tout: Address, opts: PlanLegOpts): boolean {
  return (
    (opts.expectedIn === undefined || sameAddr(tin, opts.expectedIn)) &&
    (opts.expectedOut === undefined || sameAddr(tout, opts.expectedOut))
  );
}

/** The caller's tolerance ceiling for a server-authored floor. A plan carrying `serverFloors` and
 *  no ceiling is refused rather than encoded: there would be nothing bounding the floor but the
 *  service that wrote it. */
function serverTolCeiling(caller: string, opts: PlanLegOpts): number {
  if (opts.maxTolPbps === undefined) {
    throw new Error(`${caller}: maxTolPbps is required whenever serverFloors is set`);
  }
  return opts.maxTolPbps;
}

/** The ONE binding of a server floor to a quote it did not author, shared by both builders. The
 *  floor and the plan's own fill units are both server-written, so `chainOut` for `token` is REQUIRED
 *  in every mode (missing: null). It goes through {@link floorAgainstChain} (lift, or null above the
 *  chain); in exact mode the floor must also cover the plan's summed output ({@link floorCoversQuote}),
 *  a consistency check only. Keys of `opts.chainOut` are matched case-insensitively. */
function bindServerFloor(
  caller: string,
  server: { amountOut: bigint; minOut: bigint; tolPbps: number },
  quotedTotal: bigint,
  exact: boolean,
  token: string,
  opts: PlanLegOpts,
): { amountOut: bigint; minOut: bigint; tolPbps: number } | null {
  const ceiling = serverTolCeiling(caller, opts);
  assertServerFloor(server.amountOut, server.tolPbps, server.minOut, ceiling);
  if (exact && !floorCoversQuote(quotedTotal, server)) return null;
  const want = token.toLowerCase();
  const chainOut = Object.entries(opts.chainOut ?? {}).find(([k]) => k.toLowerCase() === want)?.[1];
  if (chainOut === undefined) return null;
  const bound = floorAgainstChain(chainOut, server, ceiling);
  if (bound) assertServerFloor(bound.amountOut, bound.tolPbps, bound.minOut, ceiling);
  return bound;
}

/** EIP-7528 native sentinel (`SC.NATIVE`). Legs are always expressed in the wrapped address; only
 *  the direct-path encoder writes the sentinel, from a leg's `wrapIn`/`unwrapOut`. */
const SENTINEL = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const NATIVE = SENTINEL as Address;
const isSentinel = (a: Address): boolean => a.toLowerCase() === SENTINEL;

/** Single route-plan pipeline: every plan→calls mapping starts here — largest part first, so the
 *  sequential fallback fills the biggest slice first and residual dust rides on the last part. */
function orderedParts(plan: SwapPlan): SwapPlan['parts'] {
  return [...plan.parts].sort((a, b) => b.fraction - a.fraction);
}

/** Single call pipeline: one encoder per EIP-5792 call shape, shared by the direct N-call path,
 *  the on-chain router path, and the LP batches — identical bytes, one owner. */
/** [approve(0)?, approve(amount)]: the reset whenever a read allowance is nonzero (USDT-style
 *  tokens refuse nonzero -> nonzero, whatever the new amount). */
function approveCalls(
  token: Address,
  spender: Address,
  amount: bigint,
  opts: Pick<BuildOpts, 'allowance'>,
): ExecCall[] {
  const cur = opts.allowance?.(token, spender);
  const reset = cur !== undefined && cur > 0n ? [approveCall(token, spender, 0n)] : [];
  return [...reset, approveCall(token, spender, amount)];
}

function approveCall(token: Address, spender: Address, amount: bigint): ExecCall {
  return { to: token, data: approveCallData(spender, amount), value: 0n };
}

function wrapDepositCall(wnative: Address, value: bigint): ExecCall {
  return { to: wnative, data: wrapCallData(), value };
}

function unwrapCall(wnative: Address, amount: bigint): ExecCall {
  return {
    to: wnative,
    data: unwrapCallData(amount),
    value: 0n,
  };
}

/** Deadline is read at send time, never baked at batch-build time (see buildSwapCalls). */
function swapDeadline(opts: BuildOpts): bigint {
  return sendDeadline(opts.deadline);
}

/** Carve the caller's EXACT input across the plan's parts, in the order given.
 *
 *  Shared by BOTH execution paths (N pool calls, and one router call) so they cannot disagree
 *  about what the wallet is debited for the same plan. Each part is floored and the residual dust
 *  rides on the last one, so Σ === `amountInUnits` to the wei.
 *
 *  Without an exact total the old float path stands: `plan.amountIn` is an f64 and cannot hold 18
 *  decimals, so a max-balance swap rebuilt from it lands ONE WEI above the balance the caller
 *  checked and `transferFrom` reverts. Pass `amountInUnits` whenever it is known. */
function inputCarver(
  plan: SwapPlan,
  nParts: number,
  amountInUnits?: bigint,
): (fraction: number, i: number, decimals: number) => bigint {
  const exactIn = amountInUnits !== undefined && amountInUnits > 0n ? amountInUnits : undefined;
  const FRAC_SCALE = 1_000_000_000_000n; // 1e12: fraction precision, well inside f64's 15 digits
  let leftIn = exactIn ?? 0n;
  return (fraction: number, i: number, decimals: number): bigint => {
    if (exactIn === undefined) return toUnits(fraction * plan.amountIn, decimals);
    if (i === nParts - 1) {
      const rest = leftIn;
      leftIn = 0n;
      return rest;
    }
    const f = Number.isFinite(fraction) ? Math.min(Math.max(fraction, 0), 1) : 0;
    const slice = (exactIn * BigInt(Math.floor(f * Number(FRAC_SCALE)))) / FRAC_SCALE;
    const take = slice > leftIn ? leftIn : slice;
    leftIn -= take;
    return take;
  };
}

/** Map a router plan (router/route `best`) → ExecLeg[], largest part first (so the
 *  sequential fallback fills the biggest slice first). Direct part = 1 leg; cross part = 2 legs
 *  where leg2.amountIn = leg1.minOut (the exact bridged amount isn't known until leg1 executes).
 *  `nativeIn`/`nativeOut` flag the outer legs so the batch wraps/unwraps around them.
 *  Null when any pool address or token meta is missing. */
export function planToLegs(plan: SwapPlan, opts: PlanLegOpts): ExecLeg[] | null {
  const slip = opts.slippageFrac;
  assertSlip('planToLegs', slip);
  const legs: ExecLeg[] = [];
  const ordered = orderedParts(plan);
  // INPUT-LEG SIZING. `plan.amountIn` is an f64 and the pay leg is what the wallet is debited, so
  // rebuilding it from that float is the one place a rounding step can push the swap ABOVE the
  // balance the caller checked. With `amountInUnits` the slices are carved from THAT bigint: each
  // is floored, the residual dust rides on the smallest (last) part, and Σ === amountInUnits to
  // the wei. Without it the old float path stands, for callers that have no exact total.
  // Carved BEFORE the floors are allocated: a part floored to 0 wei is dropped, as
  // `planToRouterPlan` drops it (a 0-wei `Pool.swap` reverts `ZeroValue`), and the server floor
  // is then spread over the parts that are funded, so Σ leg floors still equals it.
  // EXACT MODE: every fill carries its wire units. Parts are then sized at the server's own
  // `amount_in`, chained hops must join to the wei, and the floors below are checked against the
  // server's per-part `amount_out` (a part quoting less than its floor's share is refused).
  // A non-positive fill lets a sibling part overspend while Σ still matches: refuse the plan.
  for (const p of ordered) {
    for (const f of p.quote.fills) {
      if ((f.amountIn !== undefined && !(f.amountIn > 0)) || !(f.amountOut > 0)) return null;
      if (f.units && (f.units.amountIn <= 0n || f.units.amountOut <= 0n)) return null;
    }
  }
  const exact = isExactPlan(ordered);
  if (exact) {
    for (const p of ordered) {
      const f = p.quote.fills;
      if (f.length !== p.route.legs.length) return null;
      for (let h = 1; h < f.length; h++) {
        if (f[h].units?.amountIn !== f[h - 1].units?.amountOut) return null;
      }
    }
    const spent = ordered.reduce((s, p) => s + (p.quote.fills[0].units?.amountIn ?? 0n), 0n);
    if (opts.amountInUnits !== undefined && spent !== opts.amountInUnits) return null;
  }
  const carveF = inputCarver(plan, ordered.length, opts.amountInUnits);
  const carve = (fraction: number, i: number, decimals: number): bigint =>
    exact ? (ordered[i].quote.fills[0].units?.amountIn ?? 0n) : carveF(fraction, i, decimals);
  const parts: SwapPlan['parts'] = [];
  const partIn: bigint[] = [];
  for (const [i, part] of ordered.entries()) {
    const tin = part.route.legs[0] && opts.tokenOf(part.route.legs[0].tokenIn);
    const last = part.route.legs.at(-1);
    const tout = last && opts.tokenOf(last.tokenOut);
    if (!tin || !tout || !boundEnds(tin.address, tout.address, opts)) return null;
    const amountIn = carve(part.fraction, i, tin.decimals);
    if (amountIn < 0n || (exact && amountIn === 0n)) return null;
    if (amountIn === 0n) continue; // fraction mode: dust carved to 0 wei is dropped
    if (opts.amountInUnits && amountIn > opts.amountInUnits) return null;
    parts.push(part);
    partIn.push(amountIn);
  }
  if (ordered.length > 0 && parts.length === 0) return null;
  // SERVER FLOORS ARE END-TO-END. `/v1/chain/*` authors ONE `min_out` per output token for the whole plan,
  // and `planToRouterPlan` floors the SUM of the parts landing that token. Encoding that floor on
  // EVERY part — or on a chained hop 2 — asks each slice to deliver the aggregate, so a split the
  // server already accepted reverts `ThresholdViolation`. Allocate it across the parts that deliver
  // the token, proportional to their quoted terminal output with the division residual on the
  // largest: Σ leg floors === the server floor exactly, and no part is floored above its own slice.
  // Verified once, against the aggregate, exactly as the router path does.
  const serverFloorByPart = new Map<number, bigint>();
  const byFloor = new Map<
    NonNullable<PlanLegOpts['serverFloors']>[string],
    { idx: number; q: bigint }[]
  >();
  for (const [i, part] of parts.entries()) {
    const last = part.route.legs.at(-1);
    const out = last && opts.tokenOf(last.tokenOut);
    const server = out && opts.serverFloors?.[out.address.toLowerCase()];
    // Floors supplied but none for what this part delivers: it lands a token the server never
    // floored, and the client slippage below would stand in for a promise nobody made.
    if (!server && opts.serverFloors) return null;
    if (!server) continue;
    byFloor.set(server, [
      ...(byFloor.get(server) ?? []),
      { idx: i, q: terminalOut(part, out.decimals) },
    ]);
  }
  const bound = new Map<
    NonNullable<PlanLegOpts['serverFloors']>[string],
    NonNullable<PlanLegOpts['serverFloors']>[string]
  >();
  for (const [served, slices] of byFloor) {
    const total = slices.reduce((s, x) => s + x.q, 0n);
    // Nothing quoted for a floored token: no slice can carry the floor. Fail closed.
    if (total <= 0n) return null;
    const token = opts.tokenOf(parts[slices[0].idx].route.legs.at(-1)!.tokenOut)!.address;
    const server = bindServerFloor('planToLegs', served, total, exact, token, opts);
    if (!server) return null;
    bound.set(served, server);
    const shares = slices.map((x) => (server.minOut * x.q) / total);
    // The division residual (≤ slices.length wei) rides on the LARGEST slice: it has the most
    // headroom, where adding it to a chained slice could floor hop 2 a wei above what hop 1 funds.
    const best = slices.reduce((b, x, k) => (x.q > slices[b].q ? k : b), 0);
    shares[best] += server.minOut - shares.reduce((s, x) => s + x, 0n);
    slices.forEach((x, k) => serverFloorByPart.set(x.idx, shares[k]));
    if (shares.reduce((s, x) => s + x, 0n) < server.minOut) return null;
  }
  for (const [i, part] of parts.entries()) {
    const rl = part.route.legs;
    // This builder encodes ONE or TWO legs; the `else` below reads `rl[0]` and `rl[1]` and nothing
    // more. A longer part used to fall into it and be encoded as its first two legs, delivering the
    // INTERMEDIATE token and calling it the swap. That is reachable now that `/route` takes
    // `max_hops` as a request parameter, so it fails closed instead: null is "no plan", which every
    // caller already handles, and `planToRouterPlan` takes any number of hops for callers that have
    // the on-chain Router.
    if (rl.length === 0 || rl.length > 2) return null;
    if (rl.length === 1) {
      const tin = opts.tokenOf(rl[0].tokenIn);
      const tout = opts.tokenOf(rl[0].tokenOut);
      if (!rl[0].poolAddr || !tin || !tout) return null;
      if (!opts.isOfficialPool(rl[0].poolAddr as Address)) return null;
      const quotedOut = terminalOut(part, tout.decimals);
      legs.push({
        pool: rl[0].poolAddr as Address,
        tokenIn: tin.address,
        tokenOut: tout.address,
        amountIn: partIn[i],
        quotedOut,
        minOut: serverFloorByPart.get(i) ?? applySlip(quotedOut, slip),
        wrapIn: opts.nativeIn,
        unwrapOut: opts.nativeOut,
      });
    } else {
      const t1in = opts.tokenOf(rl[0].tokenIn);
      const tmid = opts.tokenOf(rl[0].tokenOut);
      const t2out = opts.tokenOf(rl[1].tokenOut);
      if (!rl[0].poolAddr || !rl[1].poolAddr || !t1in || !tmid || !t2out) return null;
      // Hop 2 is encoded as `tmid -> t2out`: a part whose legs do not join would be re-chained into
      // a pair its pool was never quoted on (`planToRouterPlan` refuses the same).
      if (rl[1].tokenIn !== rl[0].tokenOut) return null;
      if (
        !opts.isOfficialPool(rl[0].poolAddr as Address) ||
        !opts.isOfficialPool(rl[1].poolAddr as Address)
      ) {
        return null;
      }
      const leg1Quoted =
        part.quote.fills[0].units?.amountOut ??
        toUnits(part.quote.fills[0].amountOut, tmid.decimals);
      // A zero first-hop quote cannot fund hop 2: `leg1MinOut` is 0, so hop 2 would be encoded
      // with `amountIn: 0n` and a floor that scales to 0 (`ThresholdViolation`/`ZeroValue`), the
      // whole point of planning being to never emit a leg with no floor. Fail closed.
      if (leg1Quoted <= 0n) return null;
      const served = opts.serverFloors?.[t2out.address.toLowerCase()];
      const server = served && bound.get(served);
      const leg2MinOut = serverFloorByPart.get(i);
      // A chained part is floored by the SERVER or not at all. A no-server fallback would floor
      // hop 2 at `q2·(1−s)²` (hop 1's floor funds hop 2, then `s` again on top) while the UI
      // promised `q2·(1−s)`: ~2× the tolerance extractable, authored here. The SDK never authors a
      // floor; fail closed and let the caller fetch `/v1/chain/route`.
      if (!server || leg2MinOut === undefined) return null;
      const leg1MinOut = applyTolPbps(leg1Quoted, server.tolPbps);
      const leg2Quoted = terminalOut(part, t2out.decimals);
      // LEG 2 IS FUNDED BY LEG 1'S FLOOR, NOT LEG 1'S QUOTE, and floored at this part's allocated
      // slice of the end-to-end server floor (`serverFloorByPart`), never the whole floor.
      legs.push({
        pool: rl[0].poolAddr as Address,
        tokenIn: t1in.address,
        tokenOut: tmid.address,
        amountIn: partIn[i],
        quotedOut: leg1Quoted,
        minOut: leg1MinOut,
        wrapIn: opts.nativeIn,
      });
      legs.push({
        pool: rl[1].poolAddr as Address,
        tokenIn: tmid.address,
        tokenOut: t2out.address,
        amountIn: leg1MinOut,
        quotedOut: leg2Quoted,
        minOut: leg2MinOut,
        unwrapOut: opts.nativeOut,
        chained: true,
      });
    }
  }
  // Funded (non-chained) legs are what the wallet is debited and approved for: never above the total.
  if (opts.amountInUnits) {
    const funded = legs.filter((l) => !l.chained);
    if (funded.some((l) => l.amountIn <= 0n || l.amountIn > opts.amountInUnits!)) return null;
    if (funded.reduce((s, l) => s + l.amountIn, 0n) !== opts.amountInUnits) return null;
  }
  return legs;
}

/** Ordered [approvals…, swaps…] calls for a routed/split swap. Approvals are deduped per
 *  (token,pool); amount is exact Σ amountIn by default, or max uint256 when `approveMax`. Gas-token
 *  legs go to the pool as `SC.NATIVE`: a `wrapIn` leg sends `value = amountIn` and needs no wrap or
 *  approval (the pool wraps on pull); an `unwrapOut` leg is paid out in native by the pool, the
 *  whole output including any positive slippage, so no wrapped-native residue is left behind.
 *  No EIP-2612 / Permit2: plain ERC-20 `approve` only.
 *
 *  `buildSwapCalls` bakes ONE `deadline` into every swap call, read at the moment it is invoked.
 *  Fine for an atomic batch (one wallet prompt, sent together), but a non-atomic multi-tx flow that
 *  approves and swaps as SEPARATE, sequentially-mined transactions can leave that deadline stale by
 *  the time the swap call actually goes out (a first-time wallet often needs 1-2 approval txs mined
 *  first). Split the two phases with `buildApprovalCalls` + `buildSwapExecCalls` and call the second
 *  one right before the swap send, so its deadline is computed then, not at batch-build time. */
function validateLegs(
  legs: ExecLeg[],
  wnative: string | undefined,
  opts: Pick<BuildOpts, 'recipient' | 'sender'>,
): void {
  let chained = false;
  const outs = new Set<string>();
  for (const leg of legs) {
    // Every swap pays `recipient` but pulls `tokenIn` from `msg.sender`: a leg spending an earlier
    // leg's output is only funded when the two are the same account.
    if (outs.has(leg.tokenIn.toLowerCase())) chained = true;
    outs.add(leg.tokenOut.toLowerCase());
    // Trust boundary: the EIP-7528 sentinel is not a contract. Approving or swapping it would
    // encode an approve to an address with no code, so a leg must carry the wrapped address.
    if (isSentinel(leg.tokenIn) || isSentinel(leg.tokenOut)) {
      throw new Error('leg carries the native sentinel: pass the wrapped-native address');
    }
    // A wrap/unwrap flag that does not match the chain's wrapped-native would send value to, or
    // withdraw from, an unrelated contract. Refuse to encode it.
    if (leg.wrapIn && (!wnative || leg.tokenIn.toLowerCase() !== wnative)) {
      throw new Error('wrapIn leg: tokenIn is not the chain wrapped native');
    }
    if (leg.unwrapOut && (!wnative || leg.tokenOut.toLowerCase() !== wnative)) {
      throw new Error('unwrapOut leg: tokenOut is not the chain wrapped native');
    }
  }
  if (chained) assertSelfDirected(opts, 'chained plan (the next swap pulls from msg.sender)');
}

/** The swap pays `recipient`; an unwrap burns, and a chained swap pulls, from `msg.sender`. They
 *  must be the same account, so an unknown sender is refused — defaulting `recipient` to it is how
 *  the wrong account gets paid. */
function assertSelfDirected(opts: Pick<BuildOpts, 'recipient' | 'sender'>, plan: string): void {
  if (!opts.sender) {
    throw new Error(`${plan}: sender is required`);
  }
  if (opts.sender.toLowerCase() !== opts.recipient.toLowerCase()) {
    throw new Error(`${plan}: recipient must be the sender`);
  }
}

/** [approvals…]: clears allowance for the swap phase. No deadline involved: safe to build and send
 *  well ahead of the swap calls. A `wrapIn` leg pays native as `value` and needs none. */
export function buildApprovalCalls(legs: ExecLeg[], opts: BuildOpts): ExecCall[] {
  validateLegs(legs, opts.wrappedNative?.toLowerCase(), opts);
  const erc20 = legs.filter((l) => !l.wrapIn);
  const exactByKey = new Map<string, bigint>();
  for (const leg of erc20) {
    const key = `${leg.tokenIn.toLowerCase()}:${leg.pool.toLowerCase()}`;
    exactByKey.set(key, (exactByKey.get(key) ?? 0n) + leg.amountIn);
  }
  const approveAmt = (key: string): bigint =>
    opts.approveMax ? MAX_UINT256 : (exactByKey.get(key) ?? 0n);
  const seen = new Set<string>();
  const approvals: ExecCall[] = [];
  for (const leg of erc20) {
    const key = `${leg.tokenIn.toLowerCase()}:${leg.pool.toLowerCase()}`;
    const amount = approveAmt(key);
    const need = !opts.needsApproval || opts.needsApproval(leg.tokenIn, leg.pool, amount);
    if (need && !seen.has(key)) {
      seen.add(key);
      approvals.push(...approveCalls(leg.tokenIn, leg.pool, amount, opts));
    }
  }
  return approvals;
}

/** [swaps…]: `sendDeadline(opts.deadline)` is read HERE, at call time: call this immediately
 *  before the send so a deadline built during an earlier approval wait cannot expire it. */
export function buildSwapExecCalls(legs: ExecLeg[], opts: BuildOpts): ExecCall[] {
  validateLegs(legs, opts.wrappedNative?.toLowerCase(), opts);
  const deadline = swapDeadline(opts);
  return legs.map((leg) => ({
    to: leg.pool,
    data: swapQeCallData(
      leg.wrapIn ? NATIVE : leg.tokenIn,
      leg.unwrapOut ? NATIVE : leg.tokenOut,
      leg.amountIn,
      leg.minOut,
      opts.recipient,
      deadline,
    ),
    value: leg.wrapIn ? leg.amountIn : 0n,
  }));
}

/** Approvals before the swaps that spend them. One shared deadline for the whole thing: correct
 *  for a single atomic batch (one wallet prompt), but see `buildApprovalCalls`/`buildSwapExecCalls`
 *  for a non-atomic, multi-tx flow. */
export function buildSwapCalls(legs: ExecLeg[], opts: BuildOpts): ExecCall[] {
  return [...buildApprovalCalls(legs, opts), ...buildSwapExecCalls(legs, opts)];
}

/** Σ msg.value across the calls (native-in legs): the total to attach to a batched send. */
export function totalValue(calls: ExecCall[]): bigint {
  return calls.reduce((a, c) => a + c.value, 0n);
}

// ── LP dual-route batches (spec §2.3/§2.4) ──────────────────────────────────────
//
// The LP routes compose the SAME primitives as a swap: plain calls from the user's account, one
// shared deadline per atomic batch, no on-chain router. Approval logic is REUSED
// (buildApprovalCalls), never duplicated.

interface TransferMintArgs {
  /** 'transfer': Route B, [approve?, deposit(X), swapLiability]. ONE approval total: the LP burn
   *  needs no allowance. Non-batchable for fresh deposits (anti-JIT); see lpRoutes gating. */
  mode: 'transfer';
  token: Address; // X: deposited, then its liability swapped in the same batch
  amount: bigint;
  targetToken: Address;
  /** Shares the deposit mints for THIS sender (post-dead-seed estimate: amt·WAD/idx − dead). */
  lpAmountIn: bigint;
  minLpAmountOut: bigint;
  /** `Pool.depositMin` floor on the shares minted; required, a zero floor is refused. */
  minLpOut: bigint;
}

/** An LP floor of zero (or less) guards nothing: a bad quote value parsed to 0 would send the
 *  burn or the liability swap unfloored. Refuse it at the encoder, the one place every route passes. */
const floored = (what: string, v: bigint): bigint => {
  if (!(v > 0n)) throw new Error(`${what} must be a positive floor, got ${v}`);
  return v;
};

export function buildDepositCalls(
  pool: Address,
  args: TransferMintArgs,
  opts: BuildOpts,
): ExecCall[] {
  const deadline = swapDeadline(opts);
  floored('minLpAmountOut', args.minLpAmountOut);
  // ONE approval total: the LP burn needs no allowance. Built directly — the old path faked an
  // ExecLeg (minOut 0, never encoded as a swap) just to borrow buildApprovalCalls.
  if (isSentinel(args.token) || isSentinel(args.targetToken)) {
    throw new Error('leg carries the native sentinel: pass the wrapped-native address');
  }
  const amount = opts.approveMax ? MAX_UINT256 : args.amount;
  const need = !opts.needsApproval ? true : opts.needsApproval(args.token, pool, amount);
  const approval: ExecCall[] = need ? approveCalls(args.token, pool, amount, opts) : [];
  return [
    ...approval,
    {
      to: pool,
      data: depositCallData(args.token, args.amount, args.minLpOut),
      value: 0n,
    },
    {
      to: pool,
      data: swapLiabilityCallData(
        args.token,
        args.targetToken,
        args.lpAmountIn,
        args.minLpAmountOut,
        deadline,
      ),
      value: 0n,
    },
  ];
}

interface CrossRedeemArgs {
  /** 'cross': Route A', [withdrawTo]. Single call, no approvals. */
  mode: 'cross';
  tokenFrom: Address;
  tokenTo: Address;
  lpAmount: bigint;
  minAmountOut: bigint;
}
interface TransferRedeemArgs {
  /** 'transfer': Route B', [swapLiability, withdraw]. No approvals. Same anti-JIT caveat as
   *  Route B: the tail withdraw burns just-minted shares, so this runs sequentially after the
   *  cooldown, not atomically. */
  mode: 'transfer';
  tokenFrom: Address;
  tokenTo: Address;
  /** Shares burned by the swapLiability leg (the user's seasoned target-LP). */
  lpAmountIn: bigint;
  minLpAmountOut: bigint;
  /** Estimated target-leg shares the swapLiability mints: burned by the tail withdraw. The
   *  exact number is only known post-execution; pass a conservative floor (≥ minLpAmountOut). */
  lpWithdraw: bigint;
  minAmountOut: bigint;
}

export function buildRedeemCalls(
  pool: Address,
  args: CrossRedeemArgs | TransferRedeemArgs,
  opts: BuildOpts,
): ExecCall[] {
  const deadline = swapDeadline(opts);
  floored('minAmountOut', args.minAmountOut);
  if (args.mode === 'cross') {
    return [
      {
        to: pool,
        data: withdrawToCallData(
          args.tokenFrom,
          args.tokenTo,
          args.lpAmount,
          args.minAmountOut,
          deadline,
        ),
        value: 0n,
      },
    ];
  }
  floored('minLpAmountOut', args.minLpAmountOut);
  floored('lpWithdraw', args.lpWithdraw);
  return [
    {
      to: pool,
      data: swapLiabilityCallData(
        args.tokenFrom,
        args.tokenTo,
        args.lpAmountIn,
        args.minLpAmountOut,
        deadline,
      ),
      value: 0n,
    },
    {
      to: pool,
      data: withdrawCallData(args.tokenTo, args.lpWithdraw, args.minAmountOut, deadline),
      value: 0n,
    },
  ];
}

/** Standalone debt swap: [swapLiability]. Burns `lpAmountIn` of the `tokenFrom` leg's shares and
 *  mints `tokenTo` shares, floored. No approvals (the burn needs none). */
export function buildSwapLiabilityCalls(
  pool: Address,
  args: { tokenFrom: Address; tokenTo: Address; lpAmountIn: bigint; minLpAmountOut: bigint },
  opts: Pick<BuildOpts, 'deadline'> = {},
): ExecCall[] {
  floored('minLpAmountOut', args.minLpAmountOut);
  if (!(args.lpAmountIn > 0n))
    throw new Error(`lpAmountIn must be positive, got ${args.lpAmountIn}`);
  return [
    {
      to: pool,
      data: swapLiabilityCallData(
        args.tokenFrom,
        args.tokenTo,
        args.lpAmountIn,
        args.minLpAmountOut,
        swapDeadline(opts as BuildOpts),
      ),
      value: 0n,
    },
  ];
}

// Dual-route LP mint/redeem ranking + plans (spec §2); builders above turn them into batches.
export type { NamedPool, Route, LegFill, RouteQuote, SplitPart, SwapPlan } from './route.js';
export { poolHas, poolHolding } from './route.js';
export type { AggRow, AggregateDepthOpts, AggregatedDepthBook } from './depth.js';
export { aggregateDepthCurvesAsync, aggregatePairDepthAsync } from './depth.js';
export type { LpRouteOpts, RankedLpRoute, RankedLpPlan } from './lpRoutes.js';
export {
  hexToF64,
  toRawHex,
  wirePlanToSwap,
  rankDeposit,
  rankRedeem,
  solvencyGate,
} from './lpRoutes.js';

// ─────────────────────────────────────────────────────────────────────────────
// ON-CHAIN ROUTER
//
// The same plan, executed as ONE transaction by the `Router` contract instead of N calls from the
// wallet. Route SELECTION is unchanged — it happens in the backend quoter, and the router only
// executes what it is handed.
//
// The reason to prefer this path is not gas, it is atomicity: sent as N calls, hop 2 can revert
// after hop 1 has mined and the user is left holding an intermediate asset they never asked for.
// One transaction is all-or-nothing.
//
// THIS BUILDS FROM THE PLAN, NOT FROM `ExecLeg[]`. Going through `planToLegs` first would flatten
// the backend's parts into legs, attach a per-leg `minOut` to each, and then this code would
// regroup the legs back into the parts the backend already sent and throw those floors away —
// re-deriving, in TypeScript, a split the Rust quoter had already decided. It also capped routes
// at the two hops `planToLegs` hardcodes, while the contract takes any number. Mapping the plan
// straight across is both shorter and strictly more capable.
//
// WHAT IS NOT THE BACKEND'S TO DECIDE: the floors. `minOut` is a structural trust boundary — a
// server-authored floor is a sandwich the server can write — so the caller derives it here, from
// the quote it was shown and the slippage tolerance the user set. See `core/src/lib.rs:14`.
// ─────────────────────────────────────────────────────────────────────────────

/** One hop. `tokenIn` is implicit — the part's input first, the previous hop's output after. */
interface RouterHop {
  pool: Address;
  tokenOut: Address;
}

/** One independent path. Parts do not feed each other, so a call may carry several inputs. */
interface RouterPart {
  tokenIn: Address;
  amountIn: bigint;
  hops: RouterHop[];
}

/** The end-to-end promise, per OUTPUT TOKEN across the whole call. */
interface RouterFloor {
  token: Address;
  minOut: bigint;
}

export interface RouterPlan {
  /** `Router.swap` arg 1, in plan order (largest part first). */
  parts: RouterPart[];
  /** `Router.swap` arg 2. One entry per distinct output token, never per part.
   *
   *  EXACTLY the contract's struct, nothing more: this array is handed straight to the encoder, so
   *  an extra field here rides into the calldata layout. Anything else the caller needs about a
   *  floor lives beside it, not in it. */
  floors: RouterFloor[];
  /** msg.value to attach: the gas token wrapped before the swap. 0 unless `nativeIn`. */
  wrapValue: bigint;
  /** `WNATIVE.withdraw` amount after the swap. 0 unless `nativeOut`. Tracks the floor, not the
   *  quote — the floor is the only amount guaranteed to be there, so positive slippage stays with
   *  the user as wrapped native instead of reverting the batch. */
  unwrapAmount: bigint;
  /** Whether the user asked to be paid in the GAS TOKEN.
   *
   *  Carried explicitly because `unwrapAmount > 0n` is not the same question. A server floor can be
   *  zero, and inferring the intent from the amount meant the plan stopped unwrapping from then on:
   *  the user was silently paid in wrapped native. */
  nativeOut: boolean;
}

/**
 * Map a quoted `SwapPlan` → the exact arguments `Router.swap` takes.
 *
 * Parts are ordered largest-first, matching `planToLegs`, because both paths carve the caller's
 * exact input with the same `inputCarver` and the residual dust rides on the last part.
 *
 * FLOORS ARE PER OUTPUT TOKEN, AGGREGATED ACROSS THE WHOLE CALL — not per part. A split that lands
 * the same asset twice is floored on the TOTAL: floored per part it would refuse a fill that is
 * fine in aggregate, one path coming in light and the other more than covering it. And they are
 * end-to-end, on what the user actually asked for, so a route does not compound a tolerance per
 * hop and reject itself on a market that has not moved.
 *
 * Null (never a partial plan) when any pool address or token meta is missing, when a plan claims a
 * native leg it cannot support, or when a token resolves to the EIP-7528 sentinel — that address
 * is not a contract, and `transferFrom` against it would revert with nothing to explain why.
 */
export function planToRouterPlan(plan: SwapPlan, opts: PlanLegOpts): RouterPlan | null {
  const slip = opts.slippageFrac;
  assertSlip('planToRouterPlan', slip);
  const ordered = orderedParts(plan);
  if (ordered.length === 0) return null;
  const carve = inputCarver(plan, ordered.length, opts.amountInUnits);

  const parts: RouterPart[] = [];
  // Quoted terminal output per token, pre-slippage, keyed lowercase so a split landing the same
  // asset from two paths accumulates onto one floor.
  const quoted = new Map<string, { token: Address; amount: bigint }>();
  const inputs = new Set<string>();

  for (const [i, part] of ordered.entries()) {
    const legs = part.route.legs;
    if (legs.length === 0) return null;
    const tin = opts.tokenOf(legs[0].tokenIn);
    if (!tin || isSentinel(tin.address)) return null;

    const hops: RouterHop[] = [];
    let terminal: TokenMeta | undefined;
    for (const [h, leg] of legs.entries()) {
      // The contract takes `tokenIn` as implicit — the previous hop's output — so a route whose
      // legs do not actually join would be re-chained here into a pair the pool never listed, and
      // the mismatch would surface on chain as an opaque pool revert instead of here.
      if (h > 0 && leg.tokenIn !== legs[h - 1].tokenOut) return null;
      const tout = opts.tokenOf(leg.tokenOut);
      if (!leg.poolAddr || !tout || isSentinel(tout.address)) return null;
      if (!opts.isOfficialPool(leg.poolAddr as Address)) return null;
      hops.push({ pool: leg.poolAddr as Address, tokenOut: tout.address });
      terminal = tout;
    }
    if (!terminal || !boundEnds(tin.address, terminal.address, opts)) return null;

    const amountIn = carve(part.fraction, i, tin.decimals);
    // A part can be carved down to nothing — `inputCarver` floors every non-last slice, so a tiny
    // input split across several routes leaves the small ones empty. Sending it costs a wallet
    // prompt to reach a guaranteed `ZeroValue` revert in the pool, and flooring its quoted output
    // would promise the user a delivery that no part is funded to make.
    if (amountIn <= 0n) continue;

    parts.push({ tokenIn: tin.address, amountIn, hops });
    inputs.add(tin.address.toLowerCase());
    const key = terminal.address.toLowerCase();
    const cur = quoted.get(key);
    quoted.set(key, {
      token: terminal.address,
      amount: (cur?.amount ?? 0n) + terminalOut(part, terminal.decimals),
    });
  }
  if (parts.length === 0) return null;

  const exact = isExactPlan(ordered);
  const floors: RouterFloor[] = [];
  for (const { token, amount } of quoted.values()) {
    const server = opts.serverFloors?.[token.toLowerCase()];
    if (server) {
      const bound = bindServerFloor('planToRouterPlan', server, amount, exact, token, opts);
      if (!bound) return null;
      floors.push({ token, minOut: bound.minOut });
    } else if (opts.serverFloors) {
      // Floors supplied but none for this output: the plan delivers a token the server never
      // floored. A client-slippage floor here would be a promise nobody made. No plan.
      return null;
    } else {
      floors.push({ token, minOut: applySlip(amount, slip) });
    }
  }

  // A gas-token swap is single-asset on that side by definition — the user pays or is paid in the
  // one native token. More than one input (or output) with the flag set means the plan and the
  // flag disagree, and guessing which to believe is how you wrap the wrong amount. And the flag
  // alone does not name the token: when the caller supplies `wrappedNative`, the single input
  // (output) must BE it, or the wrap would fund — the unwrap would burn from — an unrelated
  // contract (the direct path enforces the same per leg in `validateLegs`).
  if (opts.nativeIn && inputs.size !== 1) return null;
  if (opts.nativeOut && floors.length !== 1) return null;
  const wnative = opts.wrappedNative?.toLowerCase();
  if (wnative) {
    if (opts.nativeIn) {
      const [only] = inputs;
      if (only !== wnative) return null;
    }
    if (opts.nativeOut) {
      const [only] = floors;
      if (only?.token.toLowerCase() !== wnative) return null;
    }
  }

  return {
    parts,
    floors,
    wrapValue: opts.nativeIn ? parts.reduce((a, p) => a + p.amountIn, 0n) : 0n,
    unwrapAmount: opts.nativeOut ? floors.reduce((a, f) => a + f.minOut, 0n) : 0n,
    nativeOut: opts.nativeOut === true,
  };
}

/** [wrap?, approvals…] for the router path.
 *
 *  ONE approval per INPUT TOKEN, to the router — not one per (token, pool), which is the whole UX
 *  win: a 3-hop route through three pools is one approval, not three. An allowance granted to a
 *  pool does nothing here. */
export function buildRouterApprovalCalls(
  router: Address,
  rp: RouterPlan,
  opts: Pick<BuildOpts, 'needsApproval' | 'approveMax' | 'wrappedNative' | 'allowance'>,
): ExecCall[] {
  const totals = new Map<string, { token: Address; amount: bigint }>();
  for (const part of rp.parts) {
    const key = part.tokenIn.toLowerCase();
    const cur = totals.get(key);
    totals.set(key, { token: part.tokenIn, amount: (cur?.amount ?? 0n) + part.amountIn });
  }
  const calls: ExecCall[] = [];
  if (rp.wrapValue > 0n) {
    const wnative = opts.wrappedNative;
    if (!wnative) {
      throw new Error('buildRouterApprovalCalls: nativeIn plan needs opts.wrappedNative');
    }
    calls.push(wrapDepositCall(wnative, rp.wrapValue));
  }
  for (const { token, amount } of totals.values()) {
    // Wrapped native holds no allowance before this batch wraps it, so it always needs one: the
    // caller's cached-allowance probe read a pre-batch state that cannot cover it.
    const wrapped = rp.wrapValue > 0n && token.toLowerCase() === opts.wrappedNative?.toLowerCase();
    if (!wrapped && opts.needsApproval && !opts.needsApproval(token, router, amount)) continue;
    calls.push(...approveCalls(token, router, opts.approveMax ? MAX_UINT256 : amount, opts));
  }
  return calls;
}

/** [Router.swap, unwrap?].
 *
 *  `sendDeadline(opts.deadline)` is read HERE, at call time. Call this immediately before
 *  the send: a deadline built while an approval was still mining can already be spent. */
export function buildRouterSwapExecCalls(
  router: Address,
  rp: RouterPlan,
  opts: BuildOpts,
): ExecCall[] {
  if (rp.parts.length === 0) throw new Error('buildRouterSwapExecCalls: empty plan');
  const deadline = swapDeadline(opts);
  const calls: ExecCall[] = [
    {
      to: router,
      data: routerSwapCallData(rp.parts, rp.floors, opts.recipient, deadline),
      value: 0n,
    },
  ];
  if (rp.unwrapAmount > 0n) {
    const wnative = opts.wrappedNative;
    if (!wnative) {
      throw new Error('buildRouterSwapExecCalls: nativeOut plan needs opts.wrappedNative');
    }
    // `Router.swap` pays the wrapped native to `recipient`; this withdraw burns from `msg.sender`.
    assertSelfDirected(opts, 'nativeOut plan (WNATIVE.withdraw burns from msg.sender)');
    calls.push(unwrapCall(wnative, rp.unwrapAmount));
  }
  return calls;
}

/** Wrap first (funds the approval), approve before the swap that spends it, unwrap last.
 *
 *  One shared deadline, which is correct for a single atomic batch — one wallet prompt, sent
 *  together. A non-atomic flow that mines the approval as its own transaction should call
 *  `buildRouterApprovalCalls` and `buildRouterSwapExecCalls` separately, the second one right
 *  before the send. */
export function buildRouterCalls(router: Address, rp: RouterPlan, opts: BuildOpts): ExecCall[] {
  return [
    ...buildRouterApprovalCalls(router, rp, opts),
    ...buildRouterSwapExecCalls(router, rp, opts),
  ];
}
