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
#   plugin          npm --prefix plugin ci
#   platform_tests  npm --prefix platform-tests ci
#   search_indexer  npm --prefix services/search-indexer ci
#   artefacts       scripts/ci/battery-artefacts.sh build && ... verify
set -euo pipefail

LANE="${1:-}"
if [ -z "$LANE" ]; then
  echo "usage: battery-plan.sh <lane>" >&2
  exit 2
fi

runtime=0
runtime_build=0
ui=0
plugin=0
platform_tests=0
search_indexer=0
artefacts=0

case "$LANE" in
  runtime-unit | runtime-gateway | runtime-channels | runtime-extensions | runtime-auto-reply | runtime-browser | runtime-commands | runtime-line | runtime-agents | runtime-e2e | tc-runtime)
    runtime=1
    ;;
  ui | ui-build | ui-dev-boot | tc-ui)
    ui=1
    ;;
  tests-unit)
    # runtime/dist because platform-tests/vitest.config.ts resolves eight
    # plugin-sdk subpaths through it (the rest go to runtime SOURCE via the
    # catch-all, which needs no build). plugin/node_modules because
    # easy-package-rename.test.ts runs the real esbuild from there.
    runtime=1
    runtime_build=1
    plugin=1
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

echo "runtime=$runtime"
echo "runtime_build=$runtime_build"
echo "ui=$ui"
echo "plugin=$plugin"
echo "platform_tests=$platform_tests"
echo "search_indexer=$search_indexer"
echo "artefacts=$artefacts"
