# Releasing @btr-protocol/sdk

Owner-only trigger. A `vX.Y.Z` tag runs `.github/workflows/release.yml`: it publishes npm and JSR
in one job, and fails if either side is skipped. Version bump rule: patch = fixes, minor = features
or any breaking change while 0.x, major once 1.0. Keep these in lockstep: `package.json` version,
`jsr.json` version, `server.json` version (top-level and `packages[0].version`), CHANGELOG heading
(`## X.Y.Z - YYYY-MM-DD`, not `Unreleased`). The release job checks all of them against the tag.

1. Bump the four version fields and date the CHANGELOG heading, through a PR to `main` (main is
   PR-only). Check both export maps still name the same files (the release job checks this too).
2. Merge once CI is green (`test.yml`: typecheck, tests, lint, live Monad v14 read).
3. On the merged `main`: `git fetch --prune && git status` (clean, not behind), then a signed tag:
   `git tag -s vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z`
4. The release run does, in order: verify (tag = versions = changelog = export maps), gate
   (`test.yml`), publish (`npm publish --provenance`, then `bunx jsr publish --allow-slow-types`
   over GitHub OIDC), registry check (npm and jsr.io both serve X.Y.Z, 5 minutes max), GitHub
   release from the CHANGELOG section.
   Needs repo secrets `CI_SIBLING_TOKEN` (exists) and `NPM_TOKEN` (must be added by the owner; names
   only, value never printed). JSR linkage to `btr-protocol/sdk` already exists on jsr.io.
5. If the publish job fails after npm succeeded, npm cannot republish X.Y.Z: bump to X.Y.(Z+1)
   and redo the tag, or publish the missing JSR side by hand from the same commit.
6. MCP registry (not in CI yet; run after npm serves X.Y.Z, since the registry verifies `mcpName`
   in the published package): `mcp-publisher login github && mcp-publisher publish`
   (install: `brew install mcp-publisher`). Confirm the launch line after publishing.
7. Verify: `npm view @btr-protocol/sdk version`, `curl -s https://jsr.io/@btr-protocol/sdk/meta.json`
   (`latest` and `versions`), registry search for `io.github.btr-protocol/btr-mcp`.

Note: the MCP registry composes `bunx <identifier>`, which cannot name the `btr-mcp` bin of a
two-bin package; clients should use `bunx -p @btr-protocol/sdk btr-mcp` (README). Confirm the
published listing's launch line after step 6.
