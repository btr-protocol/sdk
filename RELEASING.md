# Releasing @btr-protocol/sdk

npm, JSR and the MCP registry (`io.github.btr-protocol/btr-mcp`) publish together from one tag, by
`.github/workflows/release.yml`. Nothing publishes from a branch or a PR.

Version bump rule: patch = fixes, minor = features or any breaking change while 0.x, major once 1.0.
Keep these in lockstep: `package.json` version, `jsr.json` version, `server.json` version (top-level and
`packages[0].version`), and the CHANGELOG top heading `## X.Y.Z - YYYY-MM-DD`. `scripts/check-release.ts`
fails CI on any mismatch.

1. Land the release PR on `main` (version fields, dated CHANGELOG heading). CI (`test.yml`) must be green.
2. Tag the merged commit: `git tag -s vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z`.
3. `release.yml` runs: `ci` (the test.yml gate) and `verify` (tag == versions == CHANGELOG), then
   `publish-npm`, `publish-jsr` and `publish-mcp` in parallel (`publish-mcp` after npm), then `release`
   (GitHub release plus a check that npm and JSR both serve the version). If any job fails or is skipped,
   `release` does not run. Re-run the failed run after fixing; publish steps skip versions already live.
4. Verify: `npm view @btr-protocol/sdk version`, `curl -s https://jsr.io/@btr-protocol/sdk/meta.json`
   (`latest`), and the MCP registry entry for `io.github.btr-protocol/btr-mcp`.

One-time owner setup (not in the repo):
- npm: trusted publisher for `@btr-protocol/sdk` = GitHub `btr-protocol/sdk`, workflow `release.yml`.
- JSR: scope `btr-protocol` already linked to `btr-protocol/sdk`; OIDC needs no token.
- MCP registry: `io.github.btr-protocol/btr-mcp` namespace owned by the `btr-protocol` GitHub org/user.

Gate notes: `prepublishOnly` (fetch-abis + typecheck + test) is skipped on publish (`--ignore-scripts`)
because the `ci` job already ran the same gate on the tagged commit with the sibling pins.
Generated `src/abis/Pool.ts` and `Admin.ts` are built by `bun run fetch-abis` in the publish jobs and are
gitignored, so they are not in the repo.

Note: the MCP registry composes `bunx <identifier>`, which cannot name the `btr-mcp` bin of a
two-bin package; clients should use `bunx -p @btr-protocol/sdk btr-mcp` (README). Confirm the
published listing's launch line after the first publish.
