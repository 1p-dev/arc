#!/usr/bin/env bash
#
# The battery's job matrix, DERIVED from scripts/test-all.sh.
#
#   scripts/ci/battery-matrix.sh [lane-filter]
#
# Prints one JSON array of {"lane","timeout"} objects on stdout.
#
# There is no lane table here and there must never be one. The lanes come from
# `test-all.sh --list`, which prints what the script itself declares -- and the
# filter is handed to the script too, so lane SELECTION is its logic as well
# (`--lanes=a,b` marks the rest "(SKIPPED)"). A lane added to test-all.sh
# appears in the next battery with nothing edited here.
#
# What IS here is the per-lane timeout, which is a fact about hosted runners
# and about nothing else. The local durations are the 2026-09-03 batteries
# (.local/tmp/test-all-20260903T033915Z):
#
#   runtime-unit 21m  tests-unit 16-23m  runtime-channels 13m  runtime-agents 13m
#   runtime-extensions 7m  runtime-gateway 5m  runtime-auto-reply 4m
#   runtime-commands 2.5m  ui 2m  ui-build 1m  runtime-browser 1m
#   runtime-line 0m  search-indexer/tc-* under a minute
#
# The multiplier is NOT uniform, which a first guess of 2x got wrong. Measured
# on run 33756180567: search-indexer took the same 3.4s it takes locally, while
# runtime-commands went 150s -> 537s, and its vitest breakdown named the cause
# as `import 551s` -- the runtime's module graph transformed cold on 4 vCPU.
# The lanes that share that graph are budgeted at 3.5x with headroom; the small
# packages stay near 2x.
#
# A lane the script gains later gets DEFAULT_TIMEOUT rather than blocking the
# run; sizing it is then a one-line edit here.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FILTER="${1:-}"
DEFAULT_TIMEOUT=30

args=(--list)
[ -n "$FILTER" ] && args+=("--lanes=$FILTER")

list="$(bash "$ROOT/scripts/test-all.sh" "${args[@]}")"

# Column 1 is the lane, column 2 its directory -- or the literal "(SKIPPED)"
# when the filter excluded it. Row 1 is the header.
lanes="$(printf '%s\n' "$list" | awk 'NR>1 && $2 != "(SKIPPED)" { print $1 }')"

count="$(printf '%s' "$lanes" | grep -c . || true)"
if [ "${count:-0}" -eq 0 ]; then
  # An empty matrix would spawn no jobs and let the battery report green having
  # run nothing at all -- the exact silent pass test-all.sh's per-lane split
  # exists to remove.
  echo "battery-matrix: scripts/test-all.sh --list declared NO lanes for filter '${FILTER}'." >&2
  echo "  Check the filter against: bash scripts/test-all.sh --list" >&2
  exit 1
fi

json="["
sep=""
while read -r lane; do
  [ -n "$lane" ] || continue
  case "$lane" in
    runtime-unit | tests-unit) t=120 ;;
    runtime-channels | runtime-agents) t=90 ;;
    runtime-extensions) t=60 ;;
    runtime-gateway) t=45 ;;
    runtime-auto-reply) t=40 ;;
    runtime-commands) t=30 ;;
    runtime-browser) t=25 ;;
    ui | ui-build | ui-dev-boot | tc-runtime | tc-tests) t=25 ;;
    runtime-line | tc-ui | tc-searchidx) t=20 ;;
    search-indexer) t=15 ;;
    runtime-e2e) t=90 ;;
    *) t=$DEFAULT_TIMEOUT ;;
  esac
  json="${json}${sep}{\"lane\":\"${lane}\",\"timeout\":${t}}"
  sep=","
done <<EOF
$lanes
EOF
json="${json}]"

printf '%s\n' "$json"
