# Releasing @btr-protocol/sdk

Publishing is local, by the owner, from a clean clone at the tag. CI only checks: a `vX.Y.Z` tag runs
`.github/workflows/release.yml` (tag on `main`, tag == versions == CHANGELOG, then `test.yml`). Nothing
publishes from CI, a branch or a PR.

Version rule: semver. Patch = fixes, minor = additive features, major = any breaking change. Deprecated
exports stay through the current major. Keep in lockstep: `package.json` `version`, `jsr.json` `version`,
`server.json` `version` and `packages[0].version`, and the CHANGELOG top heading `## X.Y.Z - YYYY-MM-DD`
(`scripts/check-release.ts` fails CI on any mismatch or on differing export maps).

1. Release PR to `main` (PR-only): bump the four version fields, date the CHANGELOG heading. CI green. Merge.
2. Tag (admins only, tags-gate ruleset), on the merged `main`:
   `git tag -s vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z`. Wait for `release.yml` to go green.
3. Clean clone at the tag with the siblings pinned in `.github/actions/siblings/action.yml` (copy the shas
   from there; at 1.0.0: back `22e7ac1a`, dex-evm `3b832825`, shared `ccebe7e9`, dex-evm-v13 = dex-evm
   `e3472d0f`):
   ```sh
   cd "$(mktemp -d)"
   git clone -q --branch vX.Y.Z https://github.com/btr-protocol/sdk sdk
   pin() { git clone -q --filter=blob:none --no-checkout "https://github.com/btr-protocol/$1" "$2" && git -C "$2" checkout -q "$3"; }
   pin back back <sha>; pin dex-evm dex-evm <sha>; pin shared shared <sha>; pin dex-evm dex-evm-v13 <sha>
   cd sdk
   ```
4. Build and check (all must pass; the `src/abis` diff must be empty, as in CI; RPC/venue drift is
   report-only, as in CI):
   ```sh
   bun install --frozen-lockfile
   BTR_DEX_EVM_V13=../dex-evm-v13 bun run fetch-abis && git diff --exit-code src/abis && git diff --stat
   bunx tsgo -p tsconfig.json --noEmit
   bun test ./src ./test
   bun scripts/check-release.ts vX.Y.Z
   ```
5. Publish (npm asks for the 2FA code; `--ignore-scripts` because step 4 already ran the checks):
   ```sh
   npm publish --access public --ignore-scripts
   bunx jsr@0.16.1 publish --allow-slow-types --allow-dirty
   ```
   `--allow-dirty`: the gitignored generated ABIs (`src/abis/Pool.ts`, `Admin.ts`) must ship.
   No `--provenance`: npm provenance needs a CI OIDC token, so local publishes ship without it. Remove
   the stale npm trusted-publisher entry for `release.yml` (npmjs.com package settings) if still listed.
6. MCP registry, once `npm view @btr-protocol/sdk version` prints X.Y.Z (the registry checks `mcpName`
   against the live npm package): `mcp-publisher login github && mcp-publisher publish`
   (`brew install mcp-publisher`). The launch line is `bunx -p @btr-protocol/sdk btr-mcp`.
7. GitHub release from the CHANGELOG section:
   ```sh
   awk -v v=X.Y.Z 'index($0, "## " v " - ") == 1 { f = 1; next } /^## / { f = 0 } f' CHANGELOG.md > notes.md
   gh release create vX.Y.Z --verify-tag --title vX.Y.Z --notes-file notes.md
   ```
8. Verify: `npm view @btr-protocol/sdk version`; `curl -s https://jsr.io/@btr-protocol/sdk/meta.json | jq .latest`;
   the MCP registry search for `io.github.btr-protocol/btr-mcp`.
