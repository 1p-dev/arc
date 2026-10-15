#!/usr/bin/env bash
#
# The battery's job matrix, DERIVED from scripts/test-all.sh.
#
#   scripts/ci/battery-matrix.sh [lane-filter]
#
# Prints one JSON array of {"lane","timeout","scale","shard","shards","id","name"}
# objects on stdout: one per lane, or one per SLICE of a sharded lane (below).
# `id` names the lane's artifacts and row file and is unique per job; `name` is
# the job's title, `runtime-unit 2/4` for a slice and the bare lane otherwise.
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
#   runtime-gateway-full-boot 9m (2026-09-04, its own measurement: the same
#     files with PLAYER_ONE_TEST_MINIMAL_GATEWAY=0, back to back after the minimal
#     lane's 5m in one lock window, so an upper bound)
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
#
# `scale` is the SECOND fact about hosted runners, and a different one: the job
# timeout is how long the lane may take, while the scale is how long ONE TEST
# may take before vitest kills it (old tracker #692). A lane that finishes well
# inside its job timeout can still be full of `Test timed out in 120000ms`,
# which is what made the battery NOT CLEAN on every run and hid the real reds.
# The runtime lanes measure 2.5x the dev box per test at the same sha (the
# derivation is in runtime/test/helpers/timeout-scale.ts), so they get 3; the
# small packages, which measured at or near 1x, stay at 1 rather than being
# given headroom nothing asked for.
#
# `shards` is the THIRD fact about hosted runners: how many runners one lane is
# spread over (operator, 2026-09-23: "can we not break the ci lanes up into
# smaller chunks"). The longest lanes set the battery's wall clock and, on one
# runner each, a red sub-lane in runtime-unit stops every sub-lane after it
# (run 35783009423: five of twelve ran). Sliced, each runner pays the cold
# module graph for its own files only, and a red slice truncates only itself.
#
#   lane               shards   whole-lane timeout   per-slice timeout
#   runtime-unit          4          120                  45
#   tests-unit            4          120                  45
#   runtime-agents        3           90                  45
#   runtime-channels      2           90                  60
#   runtime-e2e           6          180                  45
#
# The slicing is test-all.sh's (`--shard=<i>/<n>`), which also says HOW each
# lane slices and refuses one it cannot -- so a count added here for a lane that
# cannot shard fails this script, not a job an hour later. A slice's timeout is
# the lane's divided by the count plus 15 minutes, because what a slice does not
# divide is the install, the cold transform of the shared module graph and, for
# tests-unit, the full runtime build: never more than the whole lane had.
shards_for() {
  case "$1" in
    runtime-unit | tests-unit) echo 4 ;;
    runtime-agents) echo 3 ;;
    # Each A2A e2e file boots real instances for four to eight minutes; at
    # three slices one reached 42 of its 45 minutes and another ran out
    # (run 35853871959, after the team-room and web SDK journeys landed).
    runtime-e2e) echo 6 ;;
    runtime-channels) echo 2 ;;
    *) echo 1 ;;
  esac
}
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FILTER="${1:-}"
DEFAULT_TIMEOUT=30
DEFAULT_SCALE=1

args=(--list)
[ -n "$FILTER" ] && args+=("--lanes=$FILTER")
# The e2e lane is opt-in in test-all.sh, so the battery asks for it the same way.
[ "${BATTERY_WITH_E2E:-}" = "1" ] && args+=(--with-e2e)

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
    # runtime-gateway kept its 45 rather than being cut to match the minimal
    # boot: the number is a ceiling, and a lane that finishes in a fifth of it
    # costs the battery nothing. runtime-gateway-full-boot inherits the work the
    # old runtime-gateway did (5m local, 45 hosted) plus the two full boots its
    # own pin adds, so it gets the same 45 with the headroom that already had.
    runtime-gateway | runtime-gateway-full-boot) t=45 ;;
    runtime-auto-reply) t=40 ;;
    # One file, one cold full boot, six turns and a 96 MB fixture: 110s on the
    # dev box (2026-09-06), so ~6.5 min at the runtime lanes' measured 3.5x.
    # The ceiling is roughly 4x that rather than 2x, because the cost this lane
    # pays is the one the gateway lanes' own note records as pathological on a
    # cold hosted worker -- the FIRST full runtime boot in a worker measured
    # 128s there against 1.7s for the next one. That adds minutes, not
    # quarter-hours, so 25 rather than the 45 the big gateway lanes carry.
    runtime-concurrency) t=25 ;;
    # One file, one 50 MB fixture, 5000 store rows and three turns, no gateway
    # boot: 66 s of tests on the dev box (2026-09-07), of which 54 s is the
    # first turn in a cold worker. ~4 min at the runtime lanes' measured 3.5x,
    # and 20 is the ceiling the other cheap runtime lanes carry.
    runtime-turn-path) t=20 ;;
    runtime-commands) t=30 ;;
    runtime-browser) t=25 ;;
    ui | ui-build | ui-dev-boot | tc-runtime | tc-tests) t=25 ;;
    runtime-line | tc-ui | tc-searchidx) t=20 ;;
    # oxlint --type-aware: 16s on the dev box, and it installs nothing beyond
    # the runtime tree it lints.
    runtime-lint) t=15 ;;
    # The other 27 steps of `pnpm check`: 66s on the dev box end to end, the
    # slowest single step 12.6s (format:check). config:docs:check joined them on
    # 2026-09-24 (#806) at 12-15s on the dev box, nearly all of it importing the
    # channel config-schema modules, several of which pull whole runtime
    # barrels (plugin-sdk/irc alone is 16s). Several parse the whole
    # TypeScript tree, so they sit with the lanes budgeted at 3.5x rather than
    # near 2x -- ~4.5 min hosted, and 20 is the ceiling with the headroom the
    # other cheap lanes carry.
    runtime-boundaries) t=20 ;;
    search-indexer) t=15 ;;
    # One small package: vitest with an injected fetch, and tsc twice. Seconds
    # on the dev box, so the cheapest ceiling the table has.
    web-sdk | tc-web-sdk) t=15 ;;
    runtime-e2e) t=180 ;;
    *) t=$DEFAULT_TIMEOUT ;;
  esac
  # Every lane whose tests run through runtime/vitest.config.ts. The other
  # packages' configs do not read the scale, so setting it for them would be a
  # number with no reader -- worse than none, because it reads as coverage.
  case "$lane" in
    # A linter runs no tests, so a per-test timeout has no reader here. Named
    # BEFORE the runtime glob rather than left to inherit a 3 that nothing
    # honours: a number with no reader reads as coverage. The boundary checks
    # are the same kind of lane and are named for the same reason.
    runtime-lint | runtime-boundaries) s=$DEFAULT_SCALE ;;
    runtime-*) s=3 ;;
    *) s=$DEFAULT_SCALE ;;
  esac
  n="$(shards_for "$lane")"
  if [ "$n" -gt 1 ]; then
    # Asked of test-all.sh, which owns how a lane slices: a lane it cannot shard
    # refuses here, by name, rather than as n harness faults in the run.
    if ! bash "$ROOT/scripts/test-all.sh" "${args[@]}" "--lanes=$lane" "--shard=1/$n" >/dev/null; then
      echo "battery-matrix: scripts/test-all.sh refused to shard '${lane}' ${n} ways (above)." >&2
      exit 1
    fi
    st=$(( (t + n - 1) / n + 15 ))
    [ "$st" -gt "$t" ] && st=$t
  else
    st=$t
  fi
  i=1
  while [ "$i" -le "$n" ]; do
    if [ "$n" -gt 1 ]; then
      id="${lane}-${i}of${n}"
      title="${lane} ${i}/${n}"
    else
      id="$lane"
      title="$lane"
    fi
    json="${json}${sep}{\"lane\":\"${lane}\",\"timeout\":${st},\"scale\":${s},\"shard\":${i},\"shards\":${n},\"id\":\"${id}\",\"name\":\"${title}\"}"
    sep=","
    i=$(( i + 1 ))
  done
done <<EOF
$lanes
EOF
json="${json}]"

printf '%s\n' "$json"
