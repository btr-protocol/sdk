# Releasing @btr-protocol/sdk

One flow. A `vX.Y.Z` tag runs `.github/workflows/release.yml`, which publishes npm and JSR and creates
the GitHub release. The MCP registry is one manual step after npm serves the version. Nothing publishes
from a branch or a PR.

Version rule: patch = fixes, minor = features or any breaking change while 0.x, major once 1.0. Keep in
lockstep: `package.json` `version`, `jsr.json` `version`, `server.json` `version` and `packages[0].version`,
and the CHANGELOG top heading `## X.Y.Z - YYYY-MM-DD`. `scripts/check-release.ts` fails CI on any mismatch
and on export maps that differ between `package.json` and `jsr.json`.

1. Release PR to `main` (PR-only): bump the four version fields and date the CHANGELOG heading. CI
   (`test.yml`) must be green. Merge.
2. Tag: an owner admin creates the tag, because the tags-gate ruleset allows only admins to create `v*`
   tags. On the merged `main`: `git fetch --prune && git checkout main && git pull --ff-only`, then
   `git tag -s vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z`.
3. `release.yml` runs in this order and stops at the first failure:
   - `verify`: tag == every version field == CHANGELOG heading; the export maps agree.
   - `gate`: `test.yml` (typecheck, tests, lint, live Monad v14 read, JSR dry run).
   - `build`: repo code runs here (`fetch-abis`, pack the tree). No OIDC.
   - `publish`: no repo code runs. `npm publish --provenance --ignore-scripts` (npm trusted publishing)
     then `jsr publish` (GitHub OIDC). No npm token exists in the workflow.
   - `check`: npm and jsr.io both serve X.Y.Z (5 minutes max).
   - `github-release`: notes from the CHANGELOG section.
   If a run fails, fix it and re-run the failed run. Publish steps skip a side that is already live, so a
   re-run publishes only what is missing.
4. MCP registry, after `check` is green (the registry verifies `mcpName` against the live npm package),
   from the tagged checkout: `mcp-publisher login github && mcp-publisher publish` (install:
   `brew install mcp-publisher`). `server.json` launches `bunx -p @btr-protocol/sdk btr-mcp`: the bin is a
   bun script and the registry cannot name a bin of a two-bin package, so the launch line is spelled out
   as runtime and package arguments. Confirm the listed launch line after publishing.
5. Verify: `npm view @btr-protocol/sdk version`; `curl -s https://jsr.io/@btr-protocol/sdk/meta.json | jq .latest`;
   the MCP registry search for `io.github.btr-protocol/btr-mcp`.

One-time owner setup (not in the repo; names only, no values):
- npm: trusted publisher on package `@btr-protocol/sdk` = GitHub repository `btr-protocol/sdk`, workflow
  `release.yml`, no environment. Then remove any `NPM_TOKEN` repo secret; the workflow does not use one.
- JSR: scope `btr-protocol` already linked to `btr-protocol/sdk` (OIDC, no token).
- MCP registry: namespace `io.github.btr-protocol/*` owned by the GitHub login used in step 4.
- Repo secret `CI_SIBLING_TOKEN` (read token for the pinned private siblings): already present.
- Tags-gate ruleset: `v*` tags creatable by admins only (already present).
