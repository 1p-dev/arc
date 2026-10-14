#!/usr/bin/env bash
#
# The two build outputs a fresh checkout lacks, built and then VERIFIED.
#
#   scripts/ci/battery-artefacts.sh build    # build both
#   scripts/ci/battery-artefacts.sh verify   # refuse, by name, if either is absent
#
# Why this exists (TODO.md, 2026-09-03, {971}): both are gitignored, so any
# tree that has not built them -- a hosted runner, a fresh clone, a lane
# worktree -- runs the lanes anyway and gets FALSE NUMBERS, because neither
# absence says "you forgot to build me":
#
#   runtime/assets/skills-index.json      absent -> platform-tests/unit/
#                                         legacy-memory-style-skills.test.ts
#                                         reads as a code failure
#   platform-tests/player-one-test/dist         absent -> tc-tests reports ~20 type
#                                         errors it does not otherwise have,
#                                         which looks like a real regression
#                                         against its baseline (it happened on
#                                         2026-09-03 after the player-one-test rename,
#                                         when that baseline was 23; it is 0 now,
#                                         so the same absence reads as +20)
#
# `verify` is the half that matters: building without checking leaves the same
# false number one failed build step away. It turns a missing artefact into an
# instruction naming the recipe, which is the fix TODO.md asked for.
#
# Runs from the repository root (or anywhere: paths resolve from this file).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SKILLS_INDEX="$ROOT/runtime/assets/skills-index.json"
PLAYER_ONE_TEST_DIST="$ROOT/platform-tests/player-one-test/dist/index.js"

MODE="${1:-}"

case "$MODE" in
  build)
    # A step of `pnpm --dir runtime build` too, so this is a cheap no-op on a
    # lane that already built the runtime -- and the only producer on one that
    # did not (tc-tests).
    # `cd` into runtime because the script imports the runtime's own
    # front-matter reader and `--import tsx` resolves from the working
    # directory, where the repository root has no node_modules.
    (cd "$ROOT/runtime" && node --import tsx scripts/build-skills-index.mjs)
    # player-one-test's own devDependencies (typescript) are NOT installed by
    # platform-tests' `npm ci`: npm installs a file: dependency's
    # `dependencies`, not its `devDependencies`. So it gets its own install.
    npm --prefix "$ROOT/platform-tests/player-one-test" ci
    npm --prefix "$ROOT/platform-tests/player-one-test" run build
    ;;
  verify)
    missing=0
    if [ ! -f "$SKILLS_INDEX" ]; then
      echo "battery-artefacts: MISSING runtime/assets/skills-index.json" >&2
      echo "  Without it platform-tests/unit/legacy-memory-style-skills.test.ts reads as a code failure." >&2
      echo "  Recipe: cd runtime && node --import tsx scripts/build-skills-index.mjs" >&2
      missing=1
    fi
    if [ ! -f "$PLAYER_ONE_TEST_DIST" ]; then
      echo "battery-artefacts: MISSING platform-tests/player-one-test/dist" >&2
      echo "  Without it tc-tests reads ~20 type errors it does not otherwise have --" >&2
      echo "  a false regression against its baseline." >&2
      echo "  Recipe: npm --prefix platform-tests/player-one-test ci && npm --prefix platform-tests/player-one-test run build" >&2
      missing=1
    fi
    if [ "$missing" != "0" ]; then
      echo "battery-artefacts: refusing to run a lane that would report false numbers." >&2
      exit 1
    fi
    echo "battery-artefacts: both present"
    ls -l "$SKILLS_INDEX" "$PLAYER_ONE_TEST_DIST"
    ;;
  *)
    echo "usage: battery-artefacts.sh build|verify" >&2
    exit 2
    ;;
esac
