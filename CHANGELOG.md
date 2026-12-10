# Changelog

## Unreleased

### Added

- v15 pricing laws as exact bigint mirrors of dex-evm (`/pool`): `impactStep`
  (`ImpactFloorLib.step` with the swap-armed bump and the coop flag; floor asserted against the
  contract vectors), `impactBump` (`_bump`), `impactParams` (A..DZ, KB, SW, UA of the u96 params),
  `impactDecayed`, `impactSize`, `impactEdgeOut`, `impactDisp` (disp_live: minDisp + σ·vega/1e4,
  capped at MAXD), `swapBumpAdj` (the bump a public swap pays now, from the AL arm lag at C3 @240);
  the push toll bump `bumpToll` / `legBump` / `bumpBpsAt` / `entryOf` / `tollOf` (`TollBumpLib`).
- Swap bump law D-057/D-058 (feat/v15-arm-on-D): arms when the leg's carried displacement after
  the swap |D'| ≥ UA (split slices across pairs and senders add up, opposite flow nets, H decays),
  and pays ⌈mark·kB·disp_live·(SW − dt) / (SW·20·1e6)⌉ instead of a fixed SB bps: kB per leg in
  the former SB byte, 0.05× units (`IMPACT_MAX_KB` 100 = 5×). `impactStep` and `swapBumpAdj` take
  `disp`. Asserted on every contract row: the 44 `ImpactFloorVectors.sol` rows (bump rows included)
  and the swap-bump rows `ImpactFloorLib.step` emits under forge/Solar
  (`test/fixtures/gen/SdkBumpVectors.t.sol`), coop and disp per row.
- v15 detection from chain: layout tag 15 (`storageVersion() == 14`) reads as layout 14 with
  `isV15Layout(info)`; `readBumpState` (S_BUMP_AT/LANES/CLS_E + LANE_CLS at one block, null before
  v15); `LegV14.impactC3` (C3; bits 88.. cleared on a tag-14 pool).
- CLI/MCP `impact <pool-tag> <SYMBOL>`: a leg's impact params, decayed D, swap arm lag, disp_live,
  live swap bump (pbps) and push bumps.

## 0.9.0 - 2026-12-08

The SDK is the single gateway for every BTR API read, chain read and write (front, CLI, MCP).
0.8.0 (below) was never tagged or published to npm or JSR, so 0.9.0 is the first registry release
that carries its changes too.

### Added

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

### Fixed

- `solidity.generated.ts` regenerated from the live v12 tree (dex-evm 3b832825) instead of a stale
  `abi/constants.json`: `KNOWN_FLAGS_MASK` 65531 -> 65535, `MIN_KAPPA_COV_BPS_PEGGED` 10 -> 2;
  newly exported `OpType.UPDATE_FEE_FLOOR` (16), `STALE_GRACE_BIT` (4),
  `MAX_STALE_GRACE_FLAGGED_SECS` (10). `HOOK_FLAGS_MASK` stays 1: the live linked PoolConfigLib
  (0x22169178…) accepts `HOOK_PRE_OUTFLOW` only, not the pin source's 9.

### Changed (breaking)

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

### Changed

- Monad (chain 143) RPC lists: the narrow sentio endpoints and `gm.monad.at.htw.tech` are excluded, and
  `https://monad.drpc.org` is the browser row. Generated by `scripts/gen-rpcs.ts` from the pinned dex-evm.
- MCP registry launch line is `bunx -p @btr-protocol/sdk btr-mcp` (was `bunx @btr-protocol/sdk`, which
  cannot name the `btr-mcp` bin of a two-bin package).

## 0.8.0 - 2026-11-23

### Added

- Full front parity across SDK, CLI and MCP: typed `/v1` read fetchers (summary, timeseries, activity,
  liquidity, pool params/metrics, density, oracle pushes, safety, assets, md tickers/price/ohlc,
  indicators), `lpRows`, standalone `buildSwapLiabilityCalls`, root `btrFetch`/`btrFetchRaw`/`btrApi`.
- One command table drives both `btr` and `btr-mcp` (41 tools). Builds (`build-swap`, `build-approve`,
  `build-deposit`, `build-withdraw`, `build-debt-swap`) return unsigned `{from,to,data,value}` only.
- LP and debt-swap floors derive from an on-chain preview; `--slippage-bps` (front default/cap),
  MCP cap 500 bps; every build reports `lossBps`.

### Changed (breaking)

- CLI `swap`, `lp deposit|withdraw`, `pools --list` -> `build-swap`, `build-deposit`, `build-withdraw`,
  `pool-list`. MCP `get_registry`, `list_pools`, `get_roster`, `get_abi`, `list_abis` -> `registry`,
  `pool_list`, `roster`, `abi`, `abis`; MCP arg `chainId` -> `chain`. `build-withdraw` takes raw LP shares.

### Fixed

- Route checks refuse non-positive hop amounts, chained-hop amount mismatches and any leg or approval
  above the requested input; swap slippage applies once per route, not per hop.
- CLI RPC calls send `gas` (relay refuses anonymous `eth_call` without it).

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
