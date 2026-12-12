# Changelog

## 2.0.0 - 2026-12-10

Major under the 1.0.0 rules: type fields are removed and `buildSwapCalls` returns different calls
for native MON. The deprecated v12-numbered exports and `FLAGS_V13` are still exported; their
removal moves to a later major.

Kernel v15 (protocol v2.3, `storageVersion() == 15`) support beside the live v14. The pool version
is read from chain on every read; nothing is switched by hand at the upgrade.

### Added (kernel v15, protocol v2.3)

- Staged ABI generation `pool-v15-s15` (`ABI_GENERATION_V15`): Pool, Admin and Flash from the v15
  kernel, the other chain-143 contracts carried from `pool-v14-s14`, pinned under
  `abis.lock.json` chains.143.staged. `abiGenerationOf(15)` and `readPoolAbi` pick it from the
  pool's own `storageVersion()`. Regenerated from a built kernel with
  `BTR_DEX_EVM=<built dex-evm> BTR_ABI_GEN=pool-v15-s15 BTR_ABI_UPDATE=1 bun scripts/fetch-abis.ts`.
- v15 storage layout (`layout.v15.generated.ts`): detection needs `storageVersion` 15 AND the u8
  layout tag 15, profile and curve version from POOL_COLD (slot 13); legs 64..127 and lanes 64..127
  on the hashed hi pages; the 256-lane TOKEN_INDEX; the ρ-encoded liquidity index (`idxOfRho`).
  `LegV14.lane` (0..127). A version and tag that disagree fail closed.
- v15 impact floor + follow-on toll as an exact mirror of `ImpactFloorLib.stepTx` (D-077, D-079
  paid arm): params u104 (UD at 96), AL at C3 bit 248 (bit 160 of `impactOf`), the per-block arm
  size U (`impactOf` bit 168, `decodeImpactOf`), block-numbered arm window (`impactArmAge`),
  `impactPaidArm`, `swapBumpAdj(mark, c3, now, block, s)` with s = live dispersion + KEY minFee.
  Asserted on all 48 rows of dex-evm `test/v15/ImpactFloorVectors.sol` (vendored verbatim).
- `readImpactOf` (the `impactOf` view at one pinned block), `readHaltReasons` (Admin
  `haltReasons` + `listingDelay`), `HALT_REASON`, `haltSrc`, `haltLift` (D-073 lift model: feed
  reasons on LIVE proof, MANUAL/EXPLOIT owner at once and the seat after notice), `seatLiftAt`.
- Push bump (`TollBumpLib`) on lanes 64..127: `BumpState.lanesHi` / `laneClsHi`, `BumpLeg.lane`.
- CLI/MCP `impact <pool-tag> <SYMBOL>`: params, D, arm age in blocks, block arm size, toll scale,
  the follow-on toll the next public swap pays and the push bumps.

### Changed (kernel v15)

- The v14 chain readers (`readLegMap`, `readSwapGates`) accept storageVersion 15 (same views).

### Changed

- `ABI_GENERATION` is `pool-v14-s14` (was `pool-v14-s14` in 1.0.0), the id the back serves for the
  live v14 pool; code that pins the old id must switch. Chain-143 ABIs re-pinned from dex-evm
  `e3472d0f` (the ops pin). The bundled Admin and Flash ABIs (`abis/Admin.json`,
  `fetchAbi('Admin'|'Flash', 143)`) and their pins now carry the contract's `constructor` entry, as
  dex-evm `abi/` publishes it; code that iterates them sees one more entry. Pool and MarkStore pins
  are unchanged.
- `PoolRiskParams` and `ProtocolMetricsSummary` match what the back serves for v14: `haltAnchor`
  is now `anchorHalt: boolean | null`; `flashFeeBps`, `solvencyArmed`, `refFeedId`, `refPrimary`
  and `refGate` are gone (v14 has none); `refBandBps` is `number | null`; coverage aggregates are
  optional; the served v14 pool, flag and leg fields are typed. A contract test parses recorded
  live bodies with strict schemas (an extra or a missing key fails).
- Direct single-leg path (`buildSwapCalls`, `buildApprovalCalls`, `buildSwapExecCalls`): native
  MON goes to the pool as `SC.NATIVE` with `value = amountIn`, and native output is paid by the
  pool. No wrap, approval or `withdraw(minOut)` calls, and no WMON residue. The Router path is
  unchanged (ERC-20 only).
  A `recipient` contract without a payable `receive`/`fallback` (some smart wallets) now reverts
  on native output; send WMON out instead for such recipients.

## 1.0.0 - 2026-12-10

First stable release, and the first registry release since 0.7.0. 0.8.0, 0.9.0 and 0.9.1 were
tagged or prepared but never published to npm or JSR; their notes are folded into this section.

### Stability

- Semantic versioning from 1.0.0: breaking changes to the public API (root and subpath exports,
  CLI commands and flags, MCP tool names and arguments) only in a major release.
- The deprecated v12-numbered exports (`SWAP_ENABLED_BIT`, `LIABILITY_SWAP_ENABLED_BIT`,
  `SWAP_GATED_BIT`, `DEPOSIT_GATED_BIT`, `FLASH_ENABLED_BIT`, ...) and the `FLAGS_V13` alias
  stay available through 1.x and are removed in 2.0. New code uses
  `FLAGS_V14`, `OpTypeV14` and `canonicalFlags`.
- Publishing is local from a clean tagged checkout (see RELEASING.md); the release workflow only
  verifies the tag.

### Highlights since 0.7.0

- v14 pool surface: `POOL_ABI`/`ADMIN_ABI` for the live Monad v14 pool (generation `pool-v2-s14`),
  the `Swap14` decoder, `FLAGS_V14`, `OpTypeV14`, per-pool layout detection and `readPoolAbi`
  picking the ABI from the pool's own `storageVersion()`.
- One gateway for every read and write: one API request path with shared 429 families, one relay
  read provider (`relayProvider` + `multicall`), one writer (`send`), one encoder per write
  selector.
- RPC transport retries in-band node overload on reads and rejects a whole batch on a top-level
  error.
- CLI and MCP share one command table (front parity reads, unsigned builds only).

### Added

- v14 ABI surface (live Monad pool `0xbbbbbbbd…e0C6`, `storageVersion() == 14`): `POOL_ABI` and
  `ADMIN_ABI` are regenerated from dex-evm main (236ab4fd; `abis.lock.json` chains.143.source) as
  the union of PoolHot, PoolCold and its facets (ColdAdmin, ColdLP, ColdHooks, ColdRef,
  PoolMigratorV14) plus linked-library events and errors: `Swap14`, `swapPrepaid`,
  `swapCoopFlash`, `swapCoop_cd`, `flashLoan`/`flash`, `legEpoch`, `legIdOf`, `getLegs`,
  `quoteGrossNet`, `poolHalt`, `swapGated`/`depositGated`, `hotGate`, `inSwapGate`. Entries the
  live code does not answer are dropped (facet-own `*_ADMIN()` getters; the post-v14 class hMax
  lever). A live test checks every function selector against the
  deployed hot impl, cold dispatcher and Admin impl.
- ABI generation `pool-v2-s14` (`ABI_GENERATION`): chain 143 pins every deployed name and bundles
  all seven (Pool, Admin, Flash regenerated; PoolFactory, AccessControl, LPToken, MarkStore
  carried unchanged), so no chain-143 read waits on the back serving the generation.
  `pool-v2-s12e` stays readable as `chains.143.previous` (bundled Pool/Admin/PoolFactory/
  AccessControl). `abiGenerationOf(storageVersion)` / `GENERATION_OF_STORAGE_VERSION` and
  `readPoolAbi(provider, pool)` pick the ABI from the pool's own `storageVersion()`.
- `decodeSwap14(log)`, `isSwap14`, `SWAP14_TOPIC` (`/pool`): the packed v14 swap log (sender, leg
  ids, spread, amounts, fees, mark/mid, coverage toll); `readLegMap(provider, pool, block)` and
  `resolveSwap14` map leg ids to tokens through `getLegs()` + `legIdOf`, bracketed by `legEpoch()`.
  Tested on a real Monad log (`test/fixtures/swap14-monad.json`).
- `decodeLiabilitySwapped(log)`, `LIABILITY_SWAPPED_TOPIC`: the 8-field v14 event.
- `FLAGS_V14` (v14 `Asset.flags` layout: 0 HALT, 1 SWAP_ENABLED, 2 FLASH_ENABLED, 3 COOP_ENABLED,
  4 STALE_GRACE, 5 PEGGED, 6 TOKEN_EXOTIC, 7 CLASS_ROWS, 8 KNEE, 9-12 DEPEG; GATE_SWAPS 1,
  GATE_DEPOSITS 2), `POOL_HALT_V14` kill bits, `legFlagsV14(word)`,
  `canSwap(legIn, legOut, {poolHalt, swapGated}, member)` (REDIRECT reroutes, no refusal) and the
  live `readSwapGates` (member = hot gate or `swapGate` list).
- CLI/MCP `leg-flags`, `swap-gates`, `swaps` (chain reads through the v14 ABI and decoder); `abi`
  answers chain-pinned names from the bundled live generation.
- `decodeCurve(words)` (`/pool`): a curve from its raw header + segment words, as `readCurve` reads
  them and as the back serves them (`/v1/pools/params` `legs.<sym>.curve.words`); null on a zero
  header, zero segments or a short read. Clients price storageVersion 14 pools from served words.
- `api.ts` request family: `btrFetchRaw(path, ApiOpts)` (result carries `headers`), `btrJson`,
  `btrApi(path, chainId, o)`, `btrFetch(url, o)` (raw `Response` with the same 429/timeout
  handling), `fetchJson`, `parseJson`, `HttpError`, `notServed`, `setFetchTimeoutMs`.
- Per-family 429 cooldowns shared by API and chain reads: `familyOf`, `guard429`,
  `noteHttp429`, `note429Error`, `http429Cooldown(family?)`, `http429RemainingMs(family?)`,
  `resetHttp429(family?)`, `retryAfterMs`, `RETRY_AFTER_CAP_MS`.
- `relayProvider(chainId, RelayOpts)` (`/eth`): the one read provider over BTR's `/v1/rpc` relay,
  memoized per (root, chain), JSON-RPC batch + in-flight dedupe; `fresh: true` on a request
  (deposit floor, pre-sign simulation) never joins a duplicate. Contract reads = `multicall` on it.
- `send(provider, calls, SendOpts)` (`/eth`): the one writer (estimate -> buffered gas limit ->
  `eth_sendTransaction` -> receipt), `TxCall`, `SendOpts`, `SendResult`, `TxRevertedError`;
  `decodeRevert(abis, e, label)`.
- Call builders returning `TxCall` (`calls.ts`, root export): `fnCall`, `PoolToken`,
  `batchRiskOpCall`, `claimTreasuryCalls`, `faucetClaimCalls`, `faucetRegisterCall`, `poolExitCall`.
- One encoder per write selector (`calldata.ts`): `approveCallData`, `depositCallData`,
  `depositV1CallData`, `withdrawCallData`, `withdrawToCallData`, `swapQeCallData`,
  `routerSwapCallData`, `swapLiabilityCallData`, `wrapCallData`, `unwrapCallData`; router, venue
  router and CLI `build-withdraw` encode through them (no inline write encodes left).
- `broadcast` (`/eth`): the one raw `eth_sendTransaction`.
- `fetchHalts(chainId, scope: HaltScope, query?, o?)` + CLI `halts` / MCP `halts` over the live
  `GET /v1/halts/{scope}`.
- `fetchActivity` passes the live `after=<tsMs>:<block>:<logIndex>` forward cursor (rows carry
  `block`, replies `nextAfter`).
- `fetchPoolParams`, `fetchDensity`, `fetchOraclePush` take a wire type parameter `<R>`.
- `canonicalFlags(raw, storageVersion, gates?)` and `v12FlagsOfV13` (`/pool`): a leg's raw
  `Asset.flags` in the v12 numbering. storageVersion 14 folds its v13 word with the pool-wide
  gates (`undefined` without them); above 14 is `undefined` (unknown layout); below 14 passes
  through, as the front's does. `FLAGS_V13` (`/abis`): the raw v14 bit numbering (dex-evm e3472d0f).
- `OpTypeV14` (`/pool`): the v14 admin op ordinals (dex-evm e3472d0f, 0..22). The `OpType` export
  is the v12 mirror and stops at `UPDATE_FEE_FLOOR` (16): `OPEN_GATES` (17), `UPDATE_FENCES`,
  `RETIER`, `UPDATE_HOT_GATE`, `UPDATE_CLASS_PARAMS`, `UPDATE_LEG_GRACE` are v14 only. Use
  `OpTypeV14` for any v14 pool op.
- Per-pool v14 layout reads: the storage layout is detected from the chain per pool
  (`storageVersion` 14 + layout tag, implementation slot cross-check), read before and after data
  with bounded retry across a flip, failing closed on unknown versions; `poolVersion` output field.
- `poolState` (root export): back-cached pool state with ETag (`fetchPoolState`,
  `parsePoolState`, `resetPoolStateStore`, per-leg `readAtMs`), `fetchPoolParamsBulk`,
  `activityCursor` / `fetchActivityAfter`.
- Full front parity across SDK, CLI and MCP: typed `/v1` read fetchers (summary, timeseries, activity,
  liquidity, pool params/metrics, density, oracle pushes, safety, assets, md tickers/price/ohlc,
  indicators), `lpRows`, standalone `buildSwapLiabilityCalls`, root `btrFetch`/`btrFetchRaw`/`btrApi`.
- One command table drives both `btr` and `btr-mcp` (41 tools). Builds (`build-swap`, `build-approve`,
  `build-deposit`, `build-withdraw`, `build-debt-swap`) return unsigned `{from,to,data,value}` only.
- LP and debt-swap floors derive from an on-chain preview; `--slippage-bps` (front default/cap),
  MCP cap 500 bps; every build reports `lossBps`.

### Changed (breaking)

- The v12 `Swapped` event is gone from `POOL_ABI`; v14 pools emit `Swap14` (`decodeSwap14`).
- `ABI_GENERATION` is `pool-v2-s14`; `fetchAbi('Pool', 143)` returns the v14 ABI. Pass
  `'pool-v2-s12e'` (or use `readPoolAbi`) to decode pre-upgrade history.
- v12-numbered flag constants whose v14 value differs (`SWAP_ENABLED_BIT`,
  `LIABILITY_SWAP_ENABLED_BIT`, `SWAP_GATED_BIT`, `DEPOSIT_GATED_BIT`, `FLASH_ENABLED_BIT`, ...) are
  `@deprecated` aliases, valid on v12 words and `canonicalFlags` folds only; `FLAGS_V13` is a
  deprecated alias of `FLAGS_V14`.
- `send()` is the one writer for wallets too: `opts.stack` (a `SendStack`) carries a wallet UI's hooks (EIP-5792 `wallet_sendCalls` bundle with sequential fallback, preflight, per-call `sendOne` given the only `Broadcast`). `batchModeOf`, `canBundle`, `sendCallsParams`, `isBatchRefused`, `strandingNotice` move here from the front.
- Removed `sendTransaction` (rpc) and `createPrivateKeyClient`/`Client`: use `send(privateKeyProvider(rpcUrl, key, chainId), calls)`.
- `btrFetchRaw` takes `ApiOpts` (fetch/base/query/body/timeoutMs/signal + `RequestInit` fields),
  not `RequestInit`. The old `btrFetch<T>(path, init)` JSON helper is gone: use `btrJson`;
  `btrFetch` now takes a full URL and returns the `Response`.
- `btrApi`, `ApiOpts`, `Query` move from `./protocol` to `./api` (still on the root export);
  `protocol` `io`/`api` helpers removed.
- `LiveOpts` removed: `fetchRoster`, `fetchAbis`, `fetchLiveAbi` and `RegistryOpts` take/extend
  `ApiOpts`; errors read `BTR API <status> <path>`; default timeout 15 s (was 10 s).
- `/amm` `backendBase()` defaults to `${getApiRoot()}/v1`: honours `setApiRoot()`/`BTR_API_URL`;
  env `BTR_API` and `VITE_BTR_API` are no longer read (use `BTR_API_URL` / `VITE_API`).
- `withChainId` throws on a non-positive/non-integer chain id (front: module-scope callers fail at
  load on a bad `ACTIVE_CHAIN_ID`).
- `createWalletClient`, `createPublicClient`, `writeContract`, `WriteOptions` removed: write with
  `send()`, read with `relayProvider` + `multicall`/`readContract`.
- `depositCallData`/`swapLiabilityCallData` now live in `calldata.ts`, exported from the root (no
  longer from `/router`).
- `batchRiskOpCall` / `claimTreasuryCalls` take the Admin ABI as a required last argument (no
  bundled default: keeps the 176 kB Admin ABI off pages that only build pool exits).
- CLI `rpcProvider` is `relayProvider` (same relay queue as the front).
- `formatPercentSig(n, signed?)`: the `sig` parameter is gone; one law for every percent (at least
  two decimals, three significant figures, four from |v| >= 10, trailing zeros kept). Null or
  non-finite input now returns `"-"` (was `"0.00%"`).
- CLI `swap`, `lp deposit|withdraw`, `pools --list` -> `build-swap`, `build-deposit`, `build-withdraw`,
  `pool-list`. MCP `get_registry`, `list_pools`, `get_roster`, `get_abi`, `list_abis` -> `registry`,
  `pool_list`, `roster`, `abi`, `abis`; MCP arg `chainId` -> `chain`. `build-withdraw` takes raw LP shares.

### Changed

- Monad (chain 143) RPC lists: the narrow sentio endpoints and `gm.monad.at.htw.tech` are excluded, and
  `https://monad.drpc.org` is the browser row. Generated by `scripts/gen-rpcs.ts` from the pinned dex-evm.
- MCP registry launch line is `bunx -p @btr-protocol/sdk btr-mcp` (was `bunx @btr-protocol/sdk`, which
  cannot name the `btr-mcp` bin of a two-bin package).
- CLI `metrics` and `risk` (and their MCP tool descriptions) label the yield-hook share `DELEGATED`
  (was `DEPLOYED`); JSON fields `deployedRatio`/`deployedUsd` are unchanged.

### Fixed

- RPC transport retries an in-band rate-limit or node-overload error (HTTP 200, e.g. `queue size
  exceeded`) like a 429, reads only; sends and the nonce read are never re-posted. The overload
  message is now an `RpcRateLimitError`.
- A batch answered with one top-level error object rejects every request (was: first rejected, the
  rest resolved `undefined`); a request missing from a batch response rejects.
- `solidity.generated.ts` regenerated from the live v12 tree (dex-evm 3b832825) instead of a stale
  `abi/constants.json`: `KNOWN_FLAGS_MASK` 65531 -> 65535, `MIN_KAPPA_COV_BPS_PEGGED` 10 -> 2;
  newly exported `OpType.UPDATE_FEE_FLOOR` (16), `STALE_GRACE_BIT` (4),
  `MAX_STALE_GRACE_FLAGGED_SECS` (10). `HOOK_FLAGS_MASK` stays 1: the live linked PoolConfigLib
  (0x22169178…) accepts `HOOK_PRE_OUTFLOW` only, not the pin source's 9.
- Route checks refuse non-positive hop amounts, chained-hop amount mismatches and any leg or approval
  above the requested input; swap slippage applies once per route, not per hop.
- CLI RPC calls send `gas` (relay refuses anonymous `eth_call` without it).
- Monad explorer link is monadscan.

## 0.7.0 - 2026-11-22

### Added

- Depth `step` and the server ladder: `aggregatePairDepthAsync` / `aggregateDepthCurvesAsync` send
  `opts.step` (POST body, only when provided; a non-finite or <= 0 `step` throws RangeError before any request). `AggregatedDepthBook` carries `steps` (server
  ladder), `ladder` (`{ steps, defaultIdx }`, `defaultIdx` = index of the used `step`; null when
  `steps` is absent or `step` is off it), `bid_end` / `ask_end` (`DepthEnd`: `reached_cap` |
  `stopped_on_refusal`; `size` in the to-token). `AggRow` carries `tail` (server remainder row),
  `cum_base` (to), `cum_quote` (from) and `worst`. New fields are validated (also on `aggregateDepthCurvesAsync`, which returns the validated
  wire): a malformed one is absent and a row without finite `price` / `size` / `cum` is dropped. All are absent from a back without them (`steps` absence marks an old back).
  `GateFields`, `DepthGate`, `DepthEnd` and `DepthRowWire` are exported from `amm`.

- Depth gate fields: `aggregatePairDepthAsync` books now carry `swap_gated`, `open_path` and
  `reason` (`string | null`, an open set: today `no_route`, `unread`, `halted`, `unpriced`) from
  `/v1/depth`, inverted books included. One shared `GateFields` / `DepthGate` type in `amm/aimm`
  is extended by the depth, quote, route and chain quote/route wire types.

### Breaking

- `invert: true` (`aggregatePairDepthAsync`, now also `aggregateDepthCurvesAsync`) means something
  else: the request goes out with from/to swapped and the answer is returned as is, instead of
  reciprocating prices client-side (which never re-denominated `size` / `cum`). A caller that already
  swaps from/to AND sets `invert` now gets the original pair back. `step` is in the displayed pair's
  units. Known limits of the swapped request, until the back is fixed: (1) the back composes
  multi-hop detours for (from, to) only when no hub pool has base == `to`, so for a pair held by a
  hub part built with base == your `from`, the forward book has detours and the inverted one does not
  (the two are not reciprocal); (2) a universe with built hub parts of both orientations (base == from and base == to) for the pair is
  reciprocated on neither back and carries no flag. Single-pool-per-pair universes are right on the
  old and the new back (rows on the old back sit on a non-uniform grid).

### Removed

- Local aggregation with no production caller: `aggregate`, `mergeAgg`, `depthLevelsToRows`,
  `invertDepthCurve`, the `Row` / `DepthLevel` / `DepthCurve` types, `AggregateDepthOpts`
  `unit` / `ladder` / `stepIdx`, and the required `bid_net` / `ask_net` on `DepthBookWire` (no back
  serves them; `bidNet` / `askNet` now equal `bid` / `ask`). `stepLadder` stays until the front
  reads the server's `steps`.

### Changed

- Pool `swap` / `deposit` / `withdraw` send with gas LIMIT = `eth_estimateGas` × 1.25, capped at
  16 777 216 (`gasWithBuffer`, exported from `./eth`). The wallet used to estimate on its own with
  no margin: a pool v2 call read one block later can need more gas, and the out-of-gas revert still
  bills the limit. The estimate runs from the connected account.
- `chainQuote` / `chainRoute`: callers can now cap a spread-mode server tolerance with an absolute
  `maxTolPbps` (default 10 000 pbps, 1%; validated to 100..999_000). The policy bound used to scale
  `pct` by the uint16 spread-field maximum, so `pct: 50` on a 459 pbps quote authorized 32 767 pbps
  instead of 229. A served `tol_pbps` is now also capped at `ceil(pct% of the response's
  spread_pbps) + 1`; a backend that lies about the spread remains bounded by the absolute ceiling.
- Exported `slippageTolPbps` so route calldata builders pass the same `maxTolPbps` the quote client
  enforces. Relative-mode slippage is unchanged.
- Spread-mode quotes with `pct% × spread` above 1% now need an explicit `maxTolPbps` above the
  default 10 000 pbps ceiling. Valid quotes above the caller ceiling report `ceiling_exceeded`
  with guidance to raise `maxTolPbps`; malformed spreads and non-positive amounts/floors report
  `floor_violation`.
