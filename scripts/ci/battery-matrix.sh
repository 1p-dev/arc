#!/usr/bin/env bash
#
# The battery's job matrix, DERIVED from scripts/test-all.sh.
#
#   scripts/ci/battery-matrix.sh [lane-filter]
#
# battery-capabilities: slices changed-since
#
# (That line is read by battery.yml, which comes from the default branch while
# this script comes from the ref under test: a dispatch asking for a slice
# against a ref whose copy lacks the word refuses by name, instead of the old
# script dropping the token it does not understand and running the rest.)
#
# Prints one JSON array of {"lane","timeout","scale","shard","shards","id","name"}
# objects on stdout: one per lane, or one per SLICE of a sharded lane (below).
# `id` names the lane's artifacts and row file and is unique per job; `name` is
# the job's title, `runtime-unit 2/4` for a slice and the bare lane otherwise.
#
# THE FILTER is comma separated, and each token is a whole lane or ONE SLICE of
# a sharded lane (operator, 2026-10-15: "can you not selectively run lanes, or
# break the lanes into smaller chunks"):
#
#   runtime-unit,tc-tests         two whole lanes
#   runtime-unit:2/4              only the second of runtime-unit's four slices
#   runtime-unit:1/4,runtime-unit:3/4,tc-tests
#
# A slice's entry is byte for byte the one the full matrix gives that slice --
# same id, name and timeout -- so its artifacts and its summary row line up
# with every other battery's. `n` must be the count this ref shards the lane
# into (shards_for below): a slice of a different cut is a different set of
# files, and evidence about it says nothing about any slice of this one.
#
# EVERY TOKEN IS CHECKED against the lanes test-all.sh declares, before
# anything else. The filter used to go straight to `--lanes=`, which only
# filters: `runtime-unti,tc-tests` quietly ran tc-tests alone and exited 0, and
# `runtime-e2e` without with_e2e did the same. A refusal names the token and
# the form it wanted.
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
#   runtime-e2e-mesh      2           60                  45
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
    # The two three-instance share journeys, one file per slice: 7 to 9.5
    # minutes each on the NAS runners, and side by side on one 2-CPU runner
    # they would be the load that turned them red in runtime-e2e.
    runtime-e2e-mesh) echo 2 ;;
    runtime-channels) echo 2 ;;
    *) echo 1 ;;
  esac
}
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FILTER="${1:-}"
DEFAULT_TIMEOUT=30
DEFAULT_SCALE=1

refuse() {
  echo "battery-matrix: $*" >&2
  exit 1
}

# The e2e lane is opt-in in test-all.sh, so the battery asks for it the same way.
e2e_args=()
[ "${BATTERY_WITH_E2E:-}" = "1" ] && e2e_args+=(--with-e2e)

# ── The filter, token by token ──────────────────────────────────────────────
# WHOLE: lanes named whole. SLICES: "<lane> <i>" lines for lanes named by slice.
# LANE_FILTER: the unique lane names, in the order given, for test-all.sh.
WHOLE=","
SLICES=""
LANE_FILTER=""
if [ -n "$FILTER" ]; then
  declared="$(bash "$ROOT/scripts/test-all.sh" --list ${e2e_args[@]+"${e2e_args[@]}"} | awk 'NR>1 && NF { print $1 }')"
  declared_e2e="$(bash "$ROOT/scripts/test-all.sh" --list --with-e2e | awk 'NR>1 && NF { print $1 }')"
  seen=","
  IFS=',' read -r -a tokens <<<"$FILTER"
  for raw in "${tokens[@]}"; do
    token="$(printf '%s' "$raw" | tr -d '[:space:]')"
    [ -n "$token" ] || continue
    # Exact duplicates are the same request twice, not a conflict.
    case "$seen" in *",$token,"*) continue ;; esac
    seen="${seen}${token},"
    if printf '%s' "$token" | grep -qE '^[a-z0-9][a-z0-9-]*$'; then
      lane="$token"
      slice=""
    elif printf '%s' "$token" | grep -qE '^[a-z0-9][a-z0-9-]*:[0-9]+/[0-9]+$'; then
      lane="${token%%:*}"
      slice="${token#*:}"
    else
      refuse "'${token}' is not a lane or a slice. Name a lane (runtime-unit) or one slice of it (runtime-unit:2/4)."
    fi
    if ! printf '%s\n' "$declared" | grep -qxF "$lane"; then
      if printf '%s\n' "$declared_e2e" | grep -qxF "$lane"; then
        refuse "'${token}' names ${lane}, which exists only with with_e2e=yes (BATTERY_WITH_E2E=1). Set it, or leave the lane out."
      fi
      refuse "'${token}' names no lane scripts/test-all.sh declares. Lanes: $(printf '%s' "$declared" | tr '\n' ' ')"
    fi
    case ",$LANE_FILTER," in *",$lane,"*) ;; *) LANE_FILTER="${LANE_FILTER}${LANE_FILTER:+,}${lane}" ;; esac
    if [ -z "$slice" ]; then
      WHOLE="${WHOLE}${lane},"
      continue
    fi
    i="${slice%/*}"
    n="${slice#*/}"
    # Checked as text before any number is compared: the emit loop below
    # matches the index as text, so `02` (or an index too large for `[`)
    # passed a numeric check and then matched no entry, and the slice was
    # dropped without a word.
    if ! printf '%s' "$i" | grep -qE '^[1-9][0-9]{0,2}$' || ! printf '%s' "$n" | grep -qE '^[1-9][0-9]{0,2}$'; then
      refuse "'${token}': a slice is <lane>:<i>/<n> with i and n plain numbers from 1, no leading zero (runtime-unit:2/4)."
    fi
    want="$(shards_for "$lane")"
    if [ "$want" -le 1 ]; then
      refuse "'${token}': ${lane} is not sliced at this ref, so it runs whole. Name it whole: ${lane}"
    fi
    if [ "$n" != "$want" ]; then
      refuse "'${token}': ${lane} is cut into ${want} slices at this ref, not ${n}. Name one of ${lane}:1/${want} .. ${lane}:${want}/${want}"
    fi
    if [ "$i" -lt 1 ] || [ "$i" -gt "$want" ]; then
      refuse "'${token}': slice ${i} is outside 1..${want}. Name one of ${lane}:1/${want} .. ${lane}:${want}/${want}"
    fi
    SLICES="${SLICES}${lane} ${i}
"
  done
  if [ -z "$LANE_FILTER" ]; then
    refuse "the filter '${FILTER}' names nothing. Leave it empty to run every lane."
  fi
  # Whole AND sliced is two answers to one question: which files run.
  while read -r lane _; do
    [ -n "$lane" ] || continue
    case "$WHOLE" in
      *",$lane,"*) refuse "'${lane}' is named both whole and as a slice. Name it whole, or name only the slices you want." ;;
    esac
  done <<EOF
$SLICES
EOF
fi

args=(--list)
[ -n "$LANE_FILTER" ] && args+=("--lanes=$LANE_FILTER")
args+=(${e2e_args[@]+"${e2e_args[@]}"})

# CHANGED-FILES MODE (BATTERY_CHANGED_SINCE, with the list of changed files in
# TEST_ALL_CHANGED_FILES): the listing gains test-all.sh's SCOPE column,
# computed ONCE here from the paths alone (scripts/lane-scope.py). A lane it
# skips takes no runner: it leaves the matrix and is named, with its reason, in
# $BATTERY_MATRIX_SIDE/skipped.json for the summary. Every other entry carries
# `scope` (full or candidate) and `reason`; a candidate lane's own job decides
# which of its tests run. The shard probe below is not given the changed list:
# how a lane slices does not depend on what changed.
CHANGED_SINCE="${BATTERY_CHANGED_SINCE:-}"
list_args=("${args[@]}")
[ -n "$CHANGED_SINCE" ] && list_args+=("--changed-since=$CHANGED_SINCE")
list="$(bash "$ROOT/scripts/test-all.sh" "${list_args[@]}")"

# Column 1 is the lane, column 2 its directory -- or the literal "(SKIPPED)"
# when the filter excluded it -- and, in changed-files mode, column 3 its
# scope. Row 1 is the header.
lanes="$(printf '%s\n' "$list" | awk 'NR>1 && $2 != "(SKIPPED)" { print $1 }')"
declare -A SCOPE=()
if [ -n "$CHANGED_SINCE" ]; then
  while read -r lane _dir scope _rest; do
    [ -n "$lane" ] && SCOPE["$lane"]="$scope"
  done <<EOF
$(printf '%s\n' "$list" | awk 'NR>1 && $2 != "(SKIPPED)"')
EOF
fi

count="$(printf '%s' "$lanes" | grep -c . || true)"
# (In changed-files mode an EMPTY MATRIX is allowed below, and only there: it
# means every lane was skipped, each named with its reason in skipped.json for
# the summary, which reports them rather than a green nothing.)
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
skipped_json="["
skipped_sep=""
while read -r lane; do
  [ -n "$lane" ] || continue
  extra=""
  if [ -n "$CHANGED_SINCE" ]; then
    lane_scope="${SCOPE[$lane]:-full:undeclared}"
    lane_reason="$(printf '%s' "${lane_scope#*:}" | tr -d '"\\')"
    case "$lane_scope" in
      skip:*)
        skipped_json="${skipped_json}${skipped_sep}{\"lane\":\"${lane}\",\"reason\":\"${lane_reason}\"}"
        skipped_sep=","
        continue
        ;;
      candidate*) extra=",\"scope\":\"candidate\",\"reason\":\"${lane_reason}\"" ;;
      *) extra=",\"scope\":\"full\",\"reason\":\"${lane_reason}\"" ;;
    esac
  fi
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
    # Two files broken out of runtime-agents, seconds on the dev box; the
    # ceiling the other cheap runtime lanes carry.
    runtime-agents-timing) t=20 ;;
    # Two journeys of 7 to 9.5 minutes on the NAS runners, one per slice
    # (shards_for), so each slice gets 60 / 2 + 15 = 45.
    runtime-e2e-mesh) t=60 ;;
    runtime-commands) t=30 ;;
    runtime-browser) t=25 ;;
    # The ui lane grew to 756 files, and on a 2-CPU runner vitest runs one
    # worker: 1210 s of tests in 1303 s on a hosted runner (run 38802382351),
    # and on mai the job ran past 25 minutes and was cancelled (v4.0.2 tag
    # battery, run 38821956769). 45 leaves room for install and build.
    ui) t=45 ;;
    # One file broken out of the ui lane, seconds on the dev box (the install
    # is most of it); the ceiling the other cheap lanes carry.
    ui-motion) t=20 ;;
    ui-build | ui-dev-boot | tc-runtime | tc-tests) t=25 ;;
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
  # WHICH POOL (operator, 2026-10-31: "use the NAS for 3 heavy lanes, and run
  # the light stuff on gh"). Light is short and small: these lanes were 1.25 h
  # of a full battery's 8.75 h of runner time (run 41116359801), so on GitHub's
  # hosted runners, side by side, they cost about a dollar and take the NAS's
  # three lane slots for none of it. They include the files broken out because
  # they measure time (runtime-agents-timing, runtime-concurrency,
  # runtime-turn-path, ui-motion), which run steadier on a runner with no
  # neighbours.
  # Everything else, and any lane added later until it is named here, runs on
  # the NAS: the e2e and mesh slices that boot gateways, the big runtime and
  # tests-unit slices, and the type-checks that need 6 GB.
  #
  # runtime-lint is the one exception, and it is hosted for now (Frank, 16 Nov:
  # "yes for now"): the type-aware lint was SIGKILLed when the NAS ran out of
  # memory (the 4.0.32 release battery), so it runs on a hosted runner like the
  # other lanes that install only the runtime tree. Move it back when the NAS
  # has the memory.
  case "$lane" in
    ui | ui-motion | ui-build | ui-dev-boot | web-sdk | tc-web-sdk | tc-ui | search-indexer | tc-searchidx | \
      runtime-lint | runtime-boundaries | runtime-line | runtime-browser | runtime-commands | runtime-auto-reply | \
      runtime-agents-timing | runtime-concurrency | runtime-turn-path) pool=hosted ;;
    *) pool=nas ;;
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
  # A lane named by slice emits only those slices, through the same lines as
  # the full matrix, so each entry is the one a full battery gives it.
  chosen=""
  if printf '%s' "$SLICES" | grep -q "^${lane} "; then
    chosen=" $(printf '%s' "$SLICES" | awk -v l="$lane" '$1 == l { printf "%s ", $2 }')"
  fi
  i=1
  while [ "$i" -le "$n" ]; do
    if [ -n "$chosen" ]; then
      case "$chosen" in
        *" $i "*) ;;
        *)
          i=$(( i + 1 ))
          continue
          ;;
      esac
    fi
    if [ "$n" -gt 1 ]; then
      id="${lane}-${i}of${n}"
      title="${lane} ${i}/${n}"
    else
      id="$lane"
      title="$lane"
    fi
    json="${json}${sep}{\"lane\":\"${lane}\",\"timeout\":${st},\"scale\":${s},\"shard\":${i},\"shards\":${n},\"id\":\"${id}\",\"name\":\"${title}\",\"pool\":\"${pool}\"${extra}}"
    sep=","
    i=$(( i + 1 ))
  done
done <<EOF
$lanes
EOF
json="${json}]"
skipped_json="${skipped_json}]"

# Every slice asked for is an entry now, or its lane was skipped by name
# (changed-files mode). A slice that silently became nothing would let the
# battery report on less than it was asked for.
while read -r lane i; do
  [ -n "$lane" ] || continue
  case "$json" in *"\"id\":\"${lane}-${i}of"*) continue ;; esac
  case "$skipped_json" in *"\"lane\":\"${lane}\""*) continue ;; esac
  refuse "slice ${i} of '${lane}' was asked for and made no entry. This is a defect in this script; nothing ran."
done <<EOF
$SLICES
EOF

# The side output: the lanes this changed-files run skips. The boot
# rehearsal is not among them, ever: it runs whenever it is asked for,
# because the base a changed-files run names usually ran with boot_matrix=no
# (the dispatch router-testing recommends), so a skip would cite as evidence
# a run that booted nothing, and nothing can check what the base ran.
# runtime-e2e is whole for the same reason (test-all.sh's `whole:`).
if [ -n "${BATTERY_MATRIX_SIDE:-}" ]; then
  mkdir -p "$BATTERY_MATRIX_SIDE"
  printf '%s\n' "$skipped_json" > "$BATTERY_MATRIX_SIDE/skipped.json"
fi

printf '%s\n' "$json"
