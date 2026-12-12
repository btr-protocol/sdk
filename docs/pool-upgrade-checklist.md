# Pool upgrade checklist

A pool kernel version bump (new `POOL_VERSION_*` / `LAYOUT_TAG_*`) ships an SDK and MCP release in the
same window. Both are this package: `bin/btr-mcp.js` is part of `@btr-protocol/sdk`, and `server.json`
pins the same version. Consumers (front, ui, multisig-proposer, examples) must move to the new release
after it is live on npm and JSR.

0. Staged generation (before the upgrade executes). The new kernel's ABIs ship as a staged
   generation beside the live one, so the SDK reads either version by `storageVersion()`:
   `BTR_DEX_EVM=<built dex-evm at the frozen sha> BTR_ABI_GEN=pool-v<N>-s<N> BTR_ABI_UPDATE=1 bun
   scripts/fetch-abis.ts` writes `abis/generations/pool-v<N>-s<N>/` and `chains.143.staged`; review
   the lock diff. After execute, the staged generation becomes `ABI_GENERATION` (step 1).
1. Layout and ABI mirrors. Re-pin `src/pool/layout.<v>.generated.ts` to the dex-evm commit that
   deployed the implementation (`LayoutVNLib.sol`). Re-generate `src/abis/solidity.generated.ts` from
   the same tree and check that every `OpType` ordinal matches `IPool.sol` (the live enum can have
   members past the mirror, e.g. `OPEN_GATES`).
2. Leg ids. Check the `v<N>LegId` mirror against on-chain `getLegs` / `legIdOf` for the deployed pool.
3. Version gate. `storageVersion()` returns the new version, slot-5 `layoutTag` matches, and the profile
   is registered. The gate must stay fail-closed for unknown versions (`src/pool/storage.ts`).
4. Tests. `test/fork-v<N>.test.ts` passes against the live implementation with `FORK_RPC_URL` (CI skips
   it; run it by hand and record the block). Mock-only coverage is not enough.
5. Release. Merge `feat(pool): ...` and the release PR (version fields, dated CHANGELOG) to main. An owner
   admin tags `vX.Y.Z` (RELEASING.md step 2); `release.yml` (verify + gate) must be green. The owner publishes npm
   and JSR locally from a clean clone at the tag (RELEASING.md steps 3-5); confirm both registries serve the exact version.
6. MCP registry (same window, after npm serves the version). `mcp-publisher login github && mcp-publisher publish`
   (RELEASING.md step 6). Confirm the listed launch line is `bunx -p @btr-protocol/sdk btr-mcp`.
7. Consumers. Bump `@btr-protocol/sdk` in front, ui, multisig-proposer and examples to the new
   `^X.Y` range, and keep the freshness check green (no more than 1 day behind latest).
8. Live proof. `npm view @btr-protocol/sdk version`, `https://jsr.io/@btr-protocol/sdk/meta.json`, the MCP
   registry search for `io.github.btr-protocol/btr-mcp`, and the pool version read from chain by api and
   front matches the new release.
