#!/usr/bin/env bash
# Local CI (no GitHub Actions). Tests and generators read sibling checkouts at fixed relative paths
# (../dex-evm, ../shared, ../back, ../dex-evm-v13), so the sdk tree plus pinned sibling worktrees are
# assembled in a temp dir and the gate runs there. Source repos: ../dex-evm ../shared ../back
# (override with DEX_EVM_REPO, SHARED_REPO, BACK_REPO). Pins as the old workflow: dex-evm 3b832825
# (v12) and e3472d0f (v13), shared ccebe7e9, back 22e7ac1a.
set -euo pipefail
if [ "${1:-}" != "--inner" ]; then
  src="$(cd "$(dirname "$0")/.." && pwd)"
  dex="${DEX_EVM_REPO:-$src/../dex-evm}"; shr="${SHARED_REPO:-$src/../shared}"; bck="${BACK_REPO:-$src/../back}"
  for r in "$dex" "$shr" "$bck"; do
    [ -e "$r/.git" ] || { echo "ci: sibling repo $r not found; set DEX_EVM_REPO/SHARED_REPO/BACK_REPO" >&2; exit 2; }
  done
  tmp="$(mktemp -d)"
  trap 'git -C "$dex" worktree remove --force "$tmp/dex-evm" 2>/dev/null; git -C "$dex" worktree remove --force "$tmp/dex-evm-v13" 2>/dev/null; git -C "$shr" worktree remove --force "$tmp/shared" 2>/dev/null; git -C "$bck" worktree remove --force "$tmp/back" 2>/dev/null; git -C "$src" worktree remove --force "$tmp/sdk" 2>/dev/null; rm -rf "$tmp"' EXIT
  git -C "$dex" worktree add -q --detach "$tmp/dex-evm" 3b832825
  git -C "$dex" worktree add -q --detach "$tmp/dex-evm-v13" e3472d0f
  git -C "$shr" worktree add -q --detach "$tmp/shared" ccebe7e9
  git -C "$bck" worktree add -q --detach "$tmp/back" 22e7ac1a
  git -C "$src" worktree add -q --detach "$tmp/sdk" HEAD
  git -C "$src" diff HEAD --binary | git -C "$tmp/sdk" apply --allow-empty
  git -C "$src" ls-files -o --exclude-standard -z | rsync -a --from0 --files-from=- "$src/" "$tmp/sdk/"
  cd "$tmp/sdk"
  BTR_DEX_EVM_V13=../dex-evm-v13 bash scripts/ci.sh --inner
  exit $?
fi
bun install --frozen-lockfile
bun scripts/gen-constants.ts && git diff --exit-code src/abis
bun scripts/check-release.ts
bun run typecheck
F="rpc-origins.txt src/eth/rpcs.generated.ts src/venues/deployments.generated.ts"
git --no-pager diff --quiet -- $F || { echo "warning: generated RPC/venue files differ from the commit (report only)"; git --no-pager diff --stat -- $F; }
bun test
bun run lint
bunx jsr@0.16.1 publish --dry-run --allow-slow-types --allow-dirty
