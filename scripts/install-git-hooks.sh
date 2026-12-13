#!/bin/sh
# Point this clone at the tracked hooks in scripts/git-hooks.
# Run once per clone:  sh scripts/install-git-hooks.sh
set -e

ROOT="$(git rev-parse --show-toplevel)"

# A relative path, stored in the shared .git/config (never committed): git runs
# hooks from the top of the working tree, so it holds from a subdirectory and
# from every linked worktree. An absolute path pinned the hooks to the worktree
# the installer ran in, and when that worktree was removed (23 Nov 2026) no
# clone's secret scan ran at all.
git -C "$ROOT" config core.hooksPath scripts/git-hooks

chmod +x "$ROOT/scripts/git-hooks/pre-commit" "$ROOT/scripts/secret-scan.mjs" "$ROOT/scripts/identity-scan.mjs" 2>/dev/null || true

echo "Installed git hooks."
echo "  core.hooksPath -> scripts/git-hooks (relative to each working tree)"
echo "Try it:  node scripts/secret-scan.mjs --help"
echo "         node scripts/identity-scan.mjs --help"
echo "Audit the whole repo:  node scripts/secret-scan.mjs --all && node scripts/identity-scan.mjs --all --public-only"
