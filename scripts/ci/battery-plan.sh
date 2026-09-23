#!/usr/bin/env bash
#
# What one battery lane needs installed and built before it can run.
#
#   scripts/ci/battery-plan.sh <lane>      # prints key=value lines
#
# ONE place decides, and an unknown lane REFUSES. A CI job that installs
# nothing still runs its command and reports whatever that produces -- a lane
# with no node_modules answers "cannot find module", which reads as a code
# failure and not as a missing setup rule. That is the same class as the two
# build artefacts below: the honest behaviour is to stop and name the gap.
#
# Keys, all 0 or 1:
#   runtime         pnpm --dir runtime install --frozen-lockfile
#   runtime_build   pnpm --dir runtime run build  (produces runtime/dist)
#   ui              npm --prefix ui ci
#   platform_tests  npm --prefix platform-tests ci
#   search_indexer  npm --prefix services/search-indexer ci
#   artefacts       scripts/ci/battery-artefacts.sh build && ... verify
#   identity        scripts/ci/install-runtime-principal.sh
#   a2a_peer        npm --prefix planning/a2a-agent-sharing/sdk-proof ci
#                   (the deterministic A2A peer the runtime-e2e lane boots)
set -euo pipefail

LANE="${1:-}"
if [ -z "$LANE" ]; then
  echo "usage: battery-plan.sh <lane>" >&2
  exit 2
fi

runtime=0
runtime_build=0
ui=0
platform_tests=0
search_indexer=0
artefacts=0
identity=0
a2a_peer=0

case "$LANE" in
  runtime-unit | runtime-gateway | runtime-gateway-full-boot | runtime-concurrency | runtime-turn-path | runtime-channels | runtime-extensions | runtime-auto-reply | runtime-browser | runtime-commands | runtime-line | runtime-agents | runtime-e2e | tc-runtime | runtime-lint | runtime-boundaries)
    # runtime-boundaries needs the runtime tree and NOT runtime_build: all 27 of
    # its steps read source, package.json and the extension trees. Measured, not
    # assumed -- the whole chain was run green in a worktree with no dist at all.
    # runtime-concurrency boots the real gateway in process, which
    # runtime-gateway already does on this same rule: the runtime tree and
    # nothing else. No dist (it imports source), and no artefacts.
    # runtime-turn-path boots no gateway at all -- it drives the runner
    # directly -- so it needs strictly less than runtime-concurrency does.
    runtime=1
    ;;
  ui | ui-build | ui-dev-boot | tc-ui)
    ui=1
    ;;
  tests-unit)
    # runtime/dist because platform-tests/vitest.config.ts resolves eight
    # plugin-sdk subpaths through it (the rest go to runtime SOURCE via the
    # catch-all, which needs no build). easy-package-rename.test.ts runs the
    # real esbuild, and takes it from this lane's own node_modules since the
    # plugin package it used to borrow from was retired.
    runtime=1
    runtime_build=1
    platform_tests=1
    artefacts=1
    ;;
  tc-tests)
    # runtime is installed for the @typescript/native binary this lane borrows
    # (platform-tests/package.json's typecheck script), not for dist:
    # platform-tests/tsconfig.json maps every plugin-sdk path at runtime/src.
    runtime=1
    platform_tests=1
    artefacts=1
    ;;
  search-indexer | tc-searchidx)
    # Same borrowed compiler, two directories up.
    runtime=1
    search_indexer=1
    ;;
  *)
    echo "battery-plan: no setup rule for lane '$LANE'." >&2
    echo "  scripts/test-all.sh declares it, so add its install/build rule to the case in" >&2
    echo "  scripts/ci/battery-plan.sh. Running it with nothing installed would report a" >&2
    echo "  module-resolution error as if it were a code failure." >&2
    exit 1
    ;;
esac

# THE OS IDENTITY BOUNDARY, which is a second axis: it follows the FILES a lane
# runs, not the package it installs, so it is decided after the case above
# rather than inside it. Two suites call prepareIdentitySeparationForTests and
# skip themselves without it -- exec-runtime.identity-argv (runtime-unit) and
# bash-tools.exec.runtime-env (runtime-agents). A skip reads as green, which is
# how #327's argv boundary went unexercised in every battery run (#690).
case "$LANE" in
  runtime-unit | runtime-agents) identity=1 ;;
esac

# THE A2A PEER FIXTURE, the same kind of second axis. runtime/test/a2a boots a
# deterministic A2A peer from planning/a2a-agent-sharing/sdk-proof, which owns
# its own package-lock.json and belongs to no workspace, so the runtime install
# does not reach it. Without it every file that starts a peer refuses with
# "@a2a-js/sdk is not installed for the peer fixture" (run 35783009423: four
# tests in two files). Only runtime-e2e collects those files.
case "$LANE" in
  runtime-e2e) a2a_peer=1 ;;
esac

echo "runtime=$runtime"
echo "runtime_build=$runtime_build"
echo "ui=$ui"
echo "platform_tests=$platform_tests"
echo "search_indexer=$search_indexer"
echo "artefacts=$artefacts"
echo "identity=$identity"
echo "a2a_peer=$a2a_peer"
