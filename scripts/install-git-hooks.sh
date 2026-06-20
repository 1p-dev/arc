#!/bin/sh
# Point this clone at the tracked hooks in scripts/git-hooks.
# Run once per clone:  sh scripts/install-git-hooks.sh
set -e

ROOT="$(git rev-parse --show-toplevel)"

# Absolute path is stored in local .git/config (never committed), so it keeps
# working when you commit from a subdirectory.
git -C "$ROOT" config core.hooksPath "$ROOT/scripts/git-hooks"

chmod +x "$ROOT/scripts/git-hooks/pre-commit" "$ROOT/scripts/secret-scan.mjs" 2>/dev/null || true

echo "Installed git hooks."
echo "  core.hooksPath -> $ROOT/scripts/git-hooks"
echo "Try it:  node scripts/secret-scan.mjs --help"
echo "Audit the whole repo:  node scripts/secret-scan.mjs --all"
