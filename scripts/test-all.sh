#!/usr/bin/env bash
#
# Run EVERY test this repository owns, in one command.
#
# Why this exists (old tracker #506): CI deliberately runs only runtime's
# `unit-fast` sub-lane -- 1,306 of 3,433 runtime test files. The operator's
# ruling is that CI stays that way and the LOCAL run covers 100%. Before this
# script, "the full run" existed only as ad-hoc commands in individual agents'
# scratch directories: untracked, undiscoverable, and deleted by a restart.
#
# Three runtime suites are opt-in behind environment variables
# (scripts/test-parallel.mjs) and four directories have no owning lane at all,
# so a bare `pnpm test` silently covers a third of the tree. Every one of those
# gaps is closed here by an explicit lane below.
#
# HONEST BY CONSTRUCTION -- the design rule for this script:
#   * every lane prints its own file/test counts, so a lane that collected
#     NOTHING shows 0 rather than passing quietly;
#   * every lane's exit code is surfaced and repeated in the final table;
#   * a lane whose output carries no recognisable summary is reported as
#     NO-SUMMARY, never as a pass. A summariser that greps for one line and
#     finds nothing must not be able to say "green".
#
# Usage:
#   scripts/test-all.sh              # everything (~90 min; measured 86 min
#                                    for 18 lanes on 2026-08-31. The old
#                                    "45-60" was stale and people planned on it.
#                                    19 lanes since 2026-09-04: the minimal
#                                    gateway boot started working, so the full
#                                    boot it stops exercising got its own lane,
#                                    and the two together cost about what
#                                    runtime-gateway alone used to.)
#   scripts/test-all.sh --list       # print the lanes and exit
#
#   PIN-ONLY: TEST_ALL_FAKE_LANE_RC=<lane>=<rc> with TEST_ALL_ALLOW_FAKE=1 forces
#   a lane's exit code so the verdict branches can be pinned by running this
#   script. Refused with exit 7 without the allow flag. Never set on a real run.
#   scripts/test-all.sh --with-e2e   # also run the e2e lane (see E2E below)
#   scripts/test-all.sh --lanes=<one lane> --shard=<i>/<n>
#                                    # run only the i-th of n slices of that
#                                    lane (see SHARDS below). CI uses it; a
#                                    run without it is exactly what it was.
#   scripts/test-all.sh --lanes=<lane>:<i>/<n>
#                                    # the same slice, spelt the way a battery
#                                    dispatch names it (lanes=runtime-unit:2/4)
#   scripts/test-all.sh --changed-since=<sha> [--lanes=...]
#                                    # each lane runs whole, only the tests the
#                                    files changed since <sha> can affect, or
#                                    nothing (UNAFFECTED), with the reason; see
#                                    CHANGED FILES below. With --list it adds a
#                                    SCOPE column and runs nothing.
#
# LOCKING: shares one machine with other agents, so it serialises through
# scripts/lock.sh under the canonical `test-runner` resource. Pass
# --no-lock only when you already hold it. If the lock helper is missing this
# script REFUSES to run (exit 6) rather than proceeding unlocked; override the
# path with TEST_ALL_LOCK. It is invoked via `bash`, so the exec bit is not
# load-bearing.
#
# E2E: `**/*.e2e.test.ts` is excluded from every default config and runs only
# under vitest.e2e.config.ts. It is NOT part of the default run here: those
# suites need a live runtime and credentials. The old smoke/e2e layers were
# quarantined on 2026-08-19 and DELETED with the tests regroup. --with-e2e runs
# the runtime e2e lane deliberately. This is stated rather than silently
# omitted, because an unstated omission is exactly the bug this script fixes.
#
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCK="${TEST_ALL_LOCK:-$ROOT/scripts/lock.sh}"
DIRTY_NOTE=""
STOP_FILE="${TEST_ALL_STOP:-$ROOT/.local/tmp/test-all.stop}"
drifted=0
OUT="${TEST_ALL_OUT:-$ROOT/.local/tmp/test-all-$(date -u +%Y%m%dT%H%M%SZ)}"

# PIN-ONLY LANE FAILURE INJECTION. TEST_ALL_FAKE_LANE_RC=<lane>=<rc>[,<lane>=<rc>]
# forces a lane's exit code, so the verdict-precedence branches can be pinned by
# RUNNING this script rather than reading it as text. It exists because the branch
# it pins -- failure beats partial -- was silently wrong for weeks precisely
# because nothing ran it, and the only genuinely failing lanes on any given box
# are slow and box-specific, so a pin built on them is green in one place and red
# in another.
#
# REFUSED (exit 7, loudly) unless TEST_ALL_ALLOW_FAKE=1 is also set. The workflow
# never sets it. A real battery that somehow inherits the variable STOPS rather
# than reporting an invented result: a hook that can lie about a lane's exit code
# is worth having only if it cannot be switched on by accident.
FAKE_RC="${TEST_ALL_FAKE_LANE_RC:-}"
if [ -n "$FAKE_RC" ] && [ "${TEST_ALL_ALLOW_FAKE:-0}" != "1" ]; then
  echo "REFUSING: TEST_ALL_FAKE_LANE_RC is set but TEST_ALL_ALLOW_FAKE=1 is not." >&2
  echo "  That hook forces a lane's exit code and exists for the verdict pins only." >&2
  echo "  A real run must never carry it: unset it, or set the allow flag deliberately." >&2
  exit 7
fi
# Announced on every run that uses it, so a log carrying fake exits cannot be
# mistaken for evidence by someone reading only the table.
[ -n "$FAKE_RC" ] && echo "test-all: FAKE LANE EXIT CODES ACTIVE (${FAKE_RC}) -- PIN RUN, NOT EVIDENCE"
# PIN-ONLY GRAPH STAGE. TEST_ALL_FAKE_SELECTOR=<script> runs in place of
# scripts/ci/affected-tests.mjs (with bash, and the same arguments), so the
# changed-files fallbacks -- a selection that fails runs the lane whole, an
# affected run that collects fewer files than it was handed is not clean --
# are pinned by running this script. Behind the same allow flag, and announced.
FAKE_SELECTOR="${TEST_ALL_FAKE_SELECTOR:-}"
if [ -n "$FAKE_SELECTOR" ] && [ "${TEST_ALL_ALLOW_FAKE:-0}" != "1" ]; then
  echo "REFUSING: TEST_ALL_FAKE_SELECTOR is set but TEST_ALL_ALLOW_FAKE=1 is not." >&2
  exit 7
fi
[ -n "$FAKE_SELECTOR" ] && echo "test-all: FAKE GRAPH STAGE ACTIVE (${FAKE_SELECTOR}) -- PIN RUN, NOT EVIDENCE"
fake_rc_for() {
  [ -n "$FAKE_RC" ] || return 1
  printf '%s' "$FAKE_RC" | tr ',' '\n' \
    | awk -F= -v l="$1" '$1 == l { print $2; f=1 } END { exit !f }'
}
WITH_E2E=0
USE_LOCK=1
GATE=0
SKIP_LANES=""
ONLY_LANES=""
LIST_ONLY=0
SHARD=""
CHANGED_SINCE=""

for arg in "$@"; do
  case "$arg" in
    --with-e2e) WITH_E2E=1 ;;
    --gate) GATE=1 ;;
    --skip=*) SKIP_LANES="${arg#*=}" ;;
    --lanes=*) ONLY_LANES="${arg#*=}" ;;
    --no-lock) USE_LOCK=0 ;;
    --list) LIST_ONLY=1 ;;
    --shard=*) SHARD="${arg#*=}" ;;
    --changed-since=*) CHANGED_SINCE="${arg#*=}" ;;
    -h|--help) sed -n '2,/^# LOCKING:/p' "${BASH_SOURCE[0]}" | sed '$d'; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

# THE SLICE SHORTHAND. `--lanes=runtime-unit:2/4` is the same run as
# `--lanes=runtime-unit --shard=2/4`, and it is turned into exactly that HERE,
# while the arguments are parsed: everything below -- the dry run, the lock
# forward, the run -- then sees only the two flags it already knows. The battery
# names slices this way (scripts/ci/battery-matrix.sh), so the local spelling
# of a CI job's slice is the one the dispatch used.
case "$ONLY_LANES" in
  *:*)
    if [ -n "$SHARD" ]; then
      echo "test-all: '--lanes=${ONLY_LANES}' already names a slice; drop --shard=${SHARD}." >&2
      exit 2
    fi
    case "$ONLY_LANES" in
      *,*)
        echo "test-all: a slice runs ONE lane, so '--lanes=${ONLY_LANES}' must name a single <lane>:<i>/<n>." >&2
        exit 2
        ;;
    esac
    SHARD="${ONLY_LANES#*:}"
    ONLY_LANES="${ONLY_LANES%%:*}"
    ;;
esac

# Does the unit lane already claim src/agents? Asked of the config itself
# rather than hardcoded, so this script stays correct both before and after
# the inherited `src/agents/**` exclusion is removed (#506). If the unit lane
# claims it, a separate agents lane would just re-run ~669 files for nothing.
agents_claimed_by_unit() {
  node --input-type=module -e '
    import { isUnitConfigTestFile } from "./vitest.unit-paths.mjs";
    process.exit(isUnitConfigTestFile("src/agents/whole-flow/whole-flow.test.ts") ? 0 : 1);
  ' >/dev/null 2>&1
}

# lane: <name> <dir> <command...>
LANES=()
# A lane DECLARES whether it reports test counts. Default "tests": vitest-style,
# must print a summary, and NO-SUMMARY is a failure -- that rule is what caught
# the tests-unit teardown crash (#596) and must not be relaxed.
#
# "no-counts": the lane legitimately prints no test summary and its EXIT CODE is
# the whole verdict (builds, boot probes). Declared rather than inferred from the
# name, because a name pattern has now been wrong twice: `*-build` covered
# ui-build and plugin-build, then ui-dev-boot arrived and was reported
# NO-SUMMARY on a run where it had booted the dev server, requested 1010 modules
# with 0 failing and exited 0. The fourth kind would have broken it again.
#
# A fifth field says how the lane SHARDS, for --shard=<i>/<n>, and a lane without
# one cannot be sharded (see SHARDS below): "test-parallel" for a lane run by
# runtime's scripts/test-parallel.mjs, which reads PLAYER_ONE_TEST_SHARDS and
# PLAYER_ONE_TEST_SHARD_INDEX; "vitest" for a lane whose command ends in a vitest
# run that takes `--shard=<i>/<n>` straight after it; "npm-vitest" for the same
# behind `npm run`, which needs a `--` before it.
add_lane() { LANES+=("$1"$'\t'"$2"$'\t'"$3"$'\t'"${4:-tests}"$'\t'"${5:-}"); }

# WHAT A LANE CAN BE AFFECTED BY, for --changed-since (see CHANGED FILES
# below). Its own table and not a sixth add_lane field: `IFS=$'\t' read` treats
# a tab as whitespace and collapses empty fields, and most lanes leave the fifth
# one empty, so a sixth would be read as the fifth and become the lane's shard
# mechanism. Three kinds, decided by scripts/lane-scope.py:
#
#   roots:<glob>,...  the lane builds or checks what it reads (type-checks,
#                     linters, builds, boot probes): it runs whole when a
#                     changed path matches, and is skipped when none does.
#   graph:<glob>,...  a vitest lane: the globs are its REACH, everything its
#                     tests import. Within it, vitest's own import graph
#                     (scripts/ci/affected-tests.mjs) picks the tests to run.
#                     `read:<glob>` is a path its tests only read, which makes
#                     the lane a candidate only when a test names or walks the
#                     changed file; `full:<glob>` makes the lane full whenever
#                     it changes.
#   whole:<reason>    the lane runs whole in every changed-files run, whatever
#                     changed (runtime-e2e, below).
#
# A lane with no declaration runs whole in a changed-files run (full:undeclared),
# and a pin (platform-tests/unit/ci-lane-scope.test.ts) requires every lane to
# declare one, so a new lane is decided on purpose.
declare -A LANE_SELECT=()
set_select() { LANE_SELECT["$1"]="$2"; }
# The runtime lanes' tests import runtime and the search indexer's contract
# modules, and READ the UI's index.html and walk ui/src (control-ui-csp,
# branding/manifest, user-prompt-verify) -- a UI change reaches them only
# through the tests that name or walk it.
RUNTIME_REACH="runtime/**,services/search-indexer/contracts/**,read:ui/index.html,read:ui/src/**"
# ui/tsconfig.app.json and the vite/vitest aliases pull these runtime files in.
UI_ROOTS="ui/**,runtime/src/canon/**,runtime/src/flowdown/lib/**,runtime/assets/flowdown/runtime/js/entry-point-schema.d.mts"
# The UI's tests import the same, and flowdown's entry-point schema module.
# They also READ the runtime's card recipes, several through a template
# (`recipes/${name}.json`, the name a bare string), so a change to one makes
# the lane full rather than leaving it to a match on the file's name.
UI_REACH="ui/**,runtime/src/canon/**,runtime/src/flowdown/lib/**,runtime/assets/flowdown/runtime/js/**,full:runtime/assets/ui-cards/**"
# platform-tests follows imports into runtime source, its extensions, test
# helpers, scripts and assets, the UI, flowdown, the deploy scripts, the web
# SDK, the search indexer and the repository's own scripts (tsconfig allowJs,
# the aliases in vitest.config.ts, and ~1,970 relative imports counted on
# 2026-10-15). Not plugin/: that directory is retired, and naming it here fails
# platform-tests/unit/plugin-directory-retired.test.ts.
TESTS_REACH="platform-tests/**,runtime/src/**,runtime/extensions/**,runtime/test/**,runtime/scripts/**,runtime/assets/**,ui/src/**,ops/deploy/**,packages/web-sdk/**,services/search-indexer/**,scripts/**"

# NOT LANES, and deliberately so: two suites are LIVE. They are listed here
# because their absence is a decision, and an undocumented absence is
# indistinguishable from an oversight -- which is how evals/agent went
# uncollected long enough for nobody to have a baseline for it.
#
#   evals/agent            27 files. Needs a live runtime (PLAYER_ONE_URL,
#                          PLAYER_ONE_TOKEN) plus SSH to the box (GATEWAY_SSH_*),
#                          and sends REAL prompts to the LLM -- 1-5 min a test.
#   platform-tests/smoke    1 file.  Needs a live runtime and the test harness;
#                          calls tools directly, so it proves plumbing, not
#                          behaviour.
#
# The former tests/legacy/{smoke,e2e} layers are gone: quarantined 2026-08-19,
# deleted in the tests regroup. Nothing here waits on them.
#
# A red in the agent suite is not automatically a code regression: it asserts
# which tools the model chose, so it can go red because the model chose
# differently. Treat those as live findings, never as gate evidence.

# --reporter=verbose so a lane that gets slower can be diagnosed FROM ITS LOG.
# unit-fast went 992s -> 1582s (+59%) between the 2026-08-22 gates on +1.5% more
# tests and neither log could name the file, because the default reporter prints
# a per-file duration only for FAILING files -- a green run printed none at all.
#
# --slowTestThreshold was the obvious fix and it is a NO-OP here: measured at
# --slowTestThreshold=1 (every test qualifies) it printed nothing, because
# test-parallel adds --silent=passed-only, and setting
# PLAYER_ONE_TEST_SHOW_PASSED_LOGS=1 to lift that did not restore it either.
# --reporter=verbose does work, verified: one line per test with its duration,
# which sorts into the answer. Costs ~12k lines in the unit log; the log is a
# file, and not being able to name a 10-minute regression cost a whole run.
add_lane runtime-unit       runtime "pnpm test -- --reporter=verbose" tests test-parallel
# canon/a2ui-chat-catalogue.test.ts checks icons against the lucide-react the
# UI installs (scripts/ci/battery-plan.sh installs ui for this lane), which no
# import graph shows.
set_select runtime-unit "graph:$RUNTIME_REACH,full:ui/package.json,full:ui/package-lock.json"
add_lane runtime-gateway    runtime "pnpm test:gateway"
set_select runtime-gateway "graph:$RUNTIME_REACH"
# THE SAME FILES, booting the REAL gateway. `runtime-gateway` above gets the
# minimal boot wherever a suite opted in (`installGatewayTestHooks`), which is
# fast and skips about forty side systems -- the resource monitor and governor,
# disk safeguards, notices, heartbeats, Sentry, the update check, the config
# reloader, the engram coordinator, lifecycle hooks. Until 2026-09-04 the
# minimal boot was dead (`VITEST === "1"` against vitest's "true"), so those
# systems were exercised on every gateway suite by accident. Making the mode
# work is what this lane pays back: it forces the opt-in off and boots the whole
# thing, so nothing that was covered by the accident stops being covered.
add_lane runtime-gateway-full-boot runtime "pnpm test:gateway:full-boot"
set_select runtime-gateway-full-boot "graph:$RUNTIME_REACH"
# THE SHAPE A PERSON HAD TO DRIVE BY HAND. Both event-loop blocks that shipped
# through a green battery -- 9182 ms at 0.3.193 and 10628 ms at 0.3.194, each
# taking a readiness probe with it -- were found only by a shakedown lane firing
# concurrent turns at a tenant while polling /readyz. No lane had that shape, so
# no lane could have caught either. This one has it: a real gateway on the
# env-gated player-one-test-harness model server, six concurrent chat.send turns to
# six sessions, a session_index.setProject and a resource-pressure notice inside
# the window, a /readyz probe every 250 ms on a worker thread, and the gateway's
# own `[event-loop] blocked for` lines read back from its log. The criteria are
# the shakedown's: longest block under 2000 ms, no probe over 1000 ms, six turns
# completing. It is RED on the commit before the 194 fix and green on main, and
# it prints the margin it ran with.
#
# Its own lane and not part of runtime-gateway: the file is `*.e2e.test.ts`, so
# the base vitest config excludes it and neither gateway lane collects it. It
# costs one cold full boot (73-110 s on the dev box) and must not be folded into
# a lane whose 300-odd suites already share one.
add_lane runtime-concurrency runtime "pnpm vitest run --config vitest.e2e.config.ts src/gateway/concurrency-readiness.e2e.test.ts"
set_select runtime-concurrency "graph:$RUNTIME_REACH"
# THE OTHER HALF OF THAT SHAPE, and the ingredients the lane above does not
# have. Four separate per-turn whole reads shipped between 0.3.193 and 0.3.204
# -- the transcript read and parsed twice inside the turn's own lane task, the
# tail append opening the whole file when its seed was missing, the transcript
# listeners walking the whole session store with a realpathSync per candidate,
# and the indexer crawl -- and load at a tenant found every one of them. The
# concurrency lane above could not: it seeds the CHAT CATALOGUE rather than the
# session store, and its burst turns run on fresh sessions rather than on the
# long transcript, so a whole-store walk and a whole-transcript parse both ran
# inside it, green, for four releases.
#
# This lane has both ingredients at once: a 50 MB transcript and 5000 session
# rows, on the session the turn is actually on. It measures what one turn may
# do -- the longest unbroken stretch of loop that carries transcript bytes, the
# synchronous prefix, and whether the store is listed at all -- each against a
# control taken on the same box moments later. 66 s of tests on the dev box, of
# which 54 s is the first turn in a cold worker; no gateway boot, because none
# of the systems a boot starts is in the measurement.
#
# Its own lane for the reason the one above has its own: the file is
# `*.e2e.test.ts` and no other lane collects it. The static half of the same
# answer is `runtime/scripts/check-turn-path-whole-reads.mjs`, in
# runtime-boundaries.
add_lane runtime-turn-path  runtime "pnpm vitest run --config vitest.e2e.config.ts src/gateway/turn-path-scan-budget.e2e.test.ts"
set_select runtime-turn-path "graph:$RUNTIME_REACH"
add_lane runtime-channels   runtime "pnpm test:channels" tests test-parallel
set_select runtime-channels "graph:$RUNTIME_REACH"
add_lane runtime-extensions runtime "pnpm test:extensions"
set_select runtime-extensions "graph:$RUNTIME_REACH"
# The directories with no owning lane, ONE PATH PER LANE. These four used to
# share a single `runtime-rest` lane, and that bundle hid the exact failure
# this script exists to catch: the zero-collection guard is per LANE, so four
# paths behind one name cannot show ONE path emptying. When the doctor tree was
# deleted (100 files under src/commands, 2026-08-22) the bundled lane would
# still have reported ~190 files and read as healthy. Not hypothetical either
# -- src/line contributes 0 today and the bundle reported fine regardless, so
# the guard had already failed silently once. Do NOT re-bundle these for
# tidiness; the repetition is the point.
add_lane runtime-auto-reply runtime "pnpm vitest run --config vitest.config.ts src/auto-reply"
set_select runtime-auto-reply "graph:$RUNTIME_REACH"
add_lane runtime-browser    runtime "pnpm vitest run --config vitest.config.ts src/browser"
set_select runtime-browser "graph:$RUNTIME_REACH"
add_lane runtime-commands   runtime "pnpm vitest run --config vitest.config.ts src/commands"
set_select runtime-commands "graph:$RUNTIME_REACH"
# src/line has no test files today. The lane is present ANYWAY, and that is a
# deliberate reversal: an earlier version added it conditionally, which is the
# vanishing behaviour this split exists to remove, wearing a conditional. A
# directory that gains a test and later loses it would appear and then silently
# drop out of the table -- and "never had tests" and "used to have tests" would
# read identically, when the second is the case worth catching.
#
# --passWithNoTests so collecting nothing is a REPORTED state rather than an
# exit 1 (measured: bare vitest exits 1 on a path matching nothing). The
# summariser turns it into ZERO-COLLECTION, which is neither a pass nor a
# crash, and the verdict names it. A permanently red row would just teach
# everyone to stop reading the output.
add_lane runtime-line       runtime "pnpm vitest run --config vitest.config.ts --passWithNoTests src/line"
set_select runtime-line "graph:$RUNTIME_REACH"
# BROKEN OUT OF runtime-agents: the two files that measure wall clock and kept
# turning a whole runtime-agents slice red on the NAS runners' load (the
# compaction window's event-loop gap, 609 and 1144 ms against 500, in runs
# 40387543532 and 40581617702; the search deadlines in runs 40180290260 and
# 40387543532). On their own lane a red names them, nothing else runs beside
# them, and a re-run costs a minute rather than a 13-minute slice. The
# exclusion is in runtime-agents' COMMAND, the same way runtime-e2e leaves out
# the timing files that own lanes, so the config still collects them here.
AGENTS_TIMING_FILES="src/agents/pi-extensions/compaction-window.event-loop.test.ts src/agents/pi-tools.search.test.ts"
if ! ( cd "$ROOT/runtime" && agents_claimed_by_unit ); then
  add_lane runtime-agents   runtime "pnpm vitest run --config vitest.config.ts src/agents$(printf ' --exclude %s' $AGENTS_TIMING_FILES)" tests vitest
  set_select runtime-agents "graph:$RUNTIME_REACH"
  add_lane runtime-agents-timing runtime "pnpm vitest run --config vitest.config.ts $AGENTS_TIMING_FILES"
  set_select runtime-agents-timing "graph:$RUNTIME_REACH"
fi
# THE LINTER, which nothing else here ran. `runtime`'s own `pnpm check` runs it,
# but no lane ran `check`, so `oxlint --type-aware` was outside every gate the
# fleet has: the 0.3.194 battery was green at fca91c87f with 27 lint errors
# standing on main, sixteen of them type-aware, every one of them in a file a
# lane had landed in the three days before. A rule nothing runs is not a rule.
#
# no-counts: a linter prints no test summary and its EXIT CODE is the whole
# verdict, the same declaration ui-build and ui-dev-boot carry.
#
# Type-aware, so it needs the type graph and is slower than a plain lint (16s on
# the dev box over ~10k files). Still the cheapest lane in the table.
add_lane runtime-lint       runtime "pnpm lint" no-counts
# The search indexer's contract module is part of its type program (below).
set_select runtime-lint "roots:runtime/**,services/search-indexer/contracts/**"
# THE REST OF `pnpm check`, which nothing here ran either. The linter above was
# only the ninth of twenty-nine steps; the other twenty-seven are five generator
# and pin checks, the formatter, the plugin-sdk export sync, and TWENTY bespoke
# boundary guards -- the extension/core import boundary, the plugin-sdk subpath
# rules, the centralised path comparison, the wire header names, the pairing
# account scope. Each one was written down after an incident, and none of them
# ran in any lane or any workflow: measured on aa81b4bbc, THREE of the
# twenty-seven were already red on main, one of them dead for three days with a
# module-resolution crash nobody could see.
#
# The lane's command derives its list from package.json's own `check` script
# rather than restating it, so a guard added to `check` is in the next battery
# with nothing edited here. It skips exactly the two steps that have their own
# lanes above -- `typecheck` (tc-runtime) and `lint` (runtime-lint) -- and
# refuses a step it cannot read rather than guessing.
#
# no-counts: the steps are checkers, not suites; their exit codes are the whole
# verdict, the same declaration runtime-lint and ui-build carry.
add_lane runtime-boundaries runtime "pnpm check:boundaries" no-counts
# scripts/docs/** too: check:rpc-methods-doc runs the RPC reference generator from there.
set_select runtime-boundaries "roots:runtime/**,docs/**,scripts/docs/**"
# BUILD LANES. A build is not a test and prints no counts: its EXIT CODE is the
# whole verdict. They exist because #584 got through everything else -- an import
# via an alias that vitest and tsconfig resolve and vite does NOT. ui tests were
# green, tc-ui was clean, and `vite build` (which is what the deploy runs) failed
# with "Failed to resolve import". Every lane the gate had could only ever agree
# with the two resolvers that were wrong.
#
# Whatever the deploy runs and the tests do not is the gap; these close it.
add_lane ui-build            ui                   "npm run build" no-counts
set_select ui-build "roots:$UI_ROOTS"
# ...and the build lane closes only the FIRST of #584's two faults. Correcting
# the alias order fixed `vite build` and left the DEV SERVER broken, because an
# alias key shaped like a bare package specifier is treated as a dependency by
# the dev-time optimizeDeps scanner whatever resolve.alias says. There was a
# state where build, tests and typechecks were all green and the thing the
# operator runs did not start. This boots it and fetches one real route.
add_lane ui-dev-boot         ui                   "node ../scripts/dev-server-boot-check.mjs" no-counts
set_select ui-dev-boot "roots:$UI_ROOTS,scripts/dev-server-boot-check.mjs"
# The plugin lanes (plugin-build, plugin, tc-plugin) retired with THE FLIP
# (chunk 23): no bundle, no sources, no tsconfig -- plugin/ holds only the
# container pre-flight scripts, which tests-unit covers.
# BROKEN OUT OF ui: the one file that measures wall clock under load and kept
# turning the whole ui lane red on the runners (CardStack.motion.test.tsx: "keeps
# an opened card where it is on Choose..." in the 4.0.33 pre-tag battery of
# 2026-11-16 and again in the battery of 2026-11-22 at e5422d91c0, each time 9 of
# 9 green alone in the same job). On its own lane a red names it, nothing runs
# beside it, and a re-run costs seconds rather than the ui lane's 20 minutes. The
# exclusion is in ui's COMMAND (`npm test -- ...` is `vitest run ...`, and a CLI
# --exclude adds to the config's own), the same way runtime-agents leaves out the
# files that own a lane, so the config still collects the file here.
UI_MOTION_FILES="src/components/ui-cards/components/CardStack.motion.test.tsx"
add_lane ui                  ui                   "npm test --$(printf ' --exclude %s' $UI_MOTION_FILES)"
set_select ui "graph:$UI_REACH"
add_lane ui-motion           ui                   "npm test -- $UI_MOTION_FILES"
set_select ui-motion "graph:$UI_REACH"
add_lane tests-unit          platform-tests       "npm run test:unit" tests npm-vitest
set_select tests-unit "graph:$TESTS_REACH"
add_lane search-indexer      services/search-indexer "npm test"
set_select search-indexer "graph:services/search-indexer/**"
# The public-link web SDK: its own package and lockfile, unit tests with an
# injected fetch. The journey against a real instance is an e2e file in
# runtime/test/a2a, collected by runtime-e2e.
add_lane web-sdk             packages/web-sdk     "npm test"
set_select web-sdk "graph:packages/web-sdk/**"
# Every *.e2e.test.ts EXCEPT the two files that own lanes above. runtime-turn-path
# and runtime-concurrency are timing measurements, each given a lane of its own
# so nothing else runs beside it; collected here as well they ran a second time
# among fifty other files, and the turn-path budget failed on the load around it
# rather than on the code (run 35783009423: `expected 300 to be less than 130`,
# while its own lane passed). The exclusion lives in THIS command, not in
# vitest.e2e.config.ts, because the two lanes above run through that config.
#
# The three-instance share journeys are left out too, for runtime-e2e-mesh
# below: 7 to 9.5 minutes each, and the e2e files most often red on the NAS
# runners' load (runs 40387543532 and 40423722304), where one slow case left
# ten more failing on its preconditions and took a 45-minute slice with them.
E2E_MESH_FILES="test/a2a/share-mesh.e2e.test.ts test/a2a/share-mesh-restart.e2e.test.ts"
if [ "$WITH_E2E" = "1" ]; then
  add_lane runtime-e2e      runtime "pnpm test:e2e --exclude src/gateway/turn-path-scan-budget.e2e.test.ts --exclude src/gateway/concurrency-readiness.e2e.test.ts$(printf ' --exclude %s' $E2E_MESH_FILES)" tests vitest
  # WHOLE in every changed-files run. The base a changed-files run names is
  # usually one that ran without --with-e2e (the dispatch router-testing
  # recommends sets with_e2e=no), so a skip here would cite as evidence a run
  # that never ran this lane, and nothing can check what the base ran.
  set_select runtime-e2e "whole:opt-in-lane-base-unchecked"
  # One file per slice in CI (scripts/ci/battery-matrix.sh), so each journey
  # has a runner to itself and a red one re-runs alone.
  add_lane runtime-e2e-mesh runtime "pnpm test:e2e $E2E_MESH_FILES" tests vitest
  set_select runtime-e2e-mesh "whole:opt-in-lane-base-unchecked"
fi

# A lane whose fixtures install OUTSIDE its own package says so before it runs.
# This script installs nothing for any lane -- every lane assumes its tree is
# installed, and in CI scripts/ci/battery-plan.sh is the one place that decides
# what a lane gets. But the deterministic A2A peer that runtime/test/a2a boots
# lives in fixtures/a2a-peer with its own lockfile, so an
# installed runtime tree does not include it, and without it four tests in two
# files fail with a setup error that reads like a red (run 35783009423). The
# note is printed on stdout and at the top of the lane log, so neither reader
# has to work out from a failing test that the fixture was never installed.
lane_note() {
  case "$1" in
    runtime-e2e | runtime-e2e-mesh)
      if [ ! -d "$ROOT/fixtures/a2a-peer/node_modules/@a2a-js/sdk" ]; then
        echo "NOTE: the A2A peer fixture is not installed, so the test/a2a files that start a peer will fail. Install it with: npm --prefix fixtures/a2a-peer ci --ignore-scripts --no-audit --no-fund"
      fi
      if [ "$1" = runtime-e2e ] && [ ! -d "$ROOT/packages/web-sdk/node_modules/@a2a-js/sdk" ]; then
        echo "NOTE: the web SDK is not installed, so test/a2a/web-sdk-journey.e2e.test.ts will fail to import it. Install it with: npm --prefix packages/web-sdk ci --no-audit --no-fund"
      fi
      ;;
  esac
}

# SHARDS. `--shard=<i>/<n>` runs the i-th of n slices of ONE lane, so the CI
# battery can spread a long lane over n runners (scripts/ci/battery-matrix.sh
# owns the counts). Without the flag nothing here changes.
#
# The slicing is the runner's own, never a file list drawn up here: vitest's
# `--shard` for a plain vitest lane, and test-parallel's shard env for the lanes
# it runs (it shards each sub-lane's files with vitest's `--shard` and gives
# every single-file sub-lane to exactly one shard). What this script adds is the
# honesty rule: a slice that collected nothing must not read as a pass. vitest
# refuses a shard count above the files it resolved, and a test-parallel slice
# with no sub-lanes prints no summary, so both already arrive as NO-SUMMARY; a
# slice that reports ZERO-COLLECTION is turned into NO-SUMMARY below as well,
# because "this path has no tests yet" is not what an empty slice means.
shard_command() {
  local cmd="$1" how="$2" i="${SHARD%/*}" n="${SHARD#*/}"
  case "$how" in
    test-parallel) printf 'PLAYER_ONE_TEST_SHARDS=%s PLAYER_ONE_TEST_SHARD_INDEX=%s %s' "$n" "$i" "$cmd" ;;
    vitest) printf '%s --shard=%s/%s' "$cmd" "$i" "$n" ;;
    npm-vitest) printf '%s -- --shard=%s/%s' "$cmd" "$i" "$n" ;;
    *) return 1 ;;
  esac
}
if [ -n "$SHARD" ]; then
  if ! printf '%s' "$SHARD" | grep -qE '^[1-9][0-9]*/[1-9][0-9]*$' \
    || [ "${SHARD%/*}" -gt "${SHARD#*/}" ]; then
    echo "test-all: --shard wants <i>/<n> with 1 <= i <= n, not '${SHARD}'." >&2
    exit 2
  fi
  # One slice of one is the whole lane, and test-parallel refuses a shard index
  # without a count above one, so 1/1 is simply no shard at all.
  [ "$SHARD" = "1/1" ] && SHARD=""
fi
if [ -n "$SHARD" ]; then
  case "$ONLY_LANES" in
    "" | *,*)
      echo "test-all: --shard slices ONE lane, so it needs --lanes=<that lane>, not '${ONLY_LANES}'." >&2
      exit 2
      ;;
  esac
  shard_how=""
  shard_found=0
  for entry in "${LANES[@]}"; do
    IFS=$'\t' read -r n d c k s <<<"$entry"
    if [ "$n" = "$ONLY_LANES" ]; then
      shard_found=1
      shard_how="$s"
    fi
  done
  if [ "$shard_found" = "1" ] && [ -z "$shard_how" ]; then
    echo "test-all: lane '${ONLY_LANES}' declares no shard mechanism, so it cannot run as ${SHARD}." >&2
    echo "  Give its add_lane a fifth field (test-parallel, vitest or npm-vitest) only if its runner can slice it." >&2
    exit 2
  fi
  if [ "$shard_found" = "0" ]; then
    echo "test-all: --shard names no test lane this run declares: '${ONLY_LANES}' (a typecheck cannot be sharded, and runtime-e2e needs --with-e2e)." >&2
    exit 2
  fi
fi

# Typechecks are part of "run them all": vitest transpiles without typechecking,
# so a type error in a package with no typecheck surfaces only if a test happens
# to execute the broken path. Every package with a tsconfig gets a lane.
TYPECHECKS=()
add_tc() { TYPECHECKS+=("$1"$'\t'"$2"$'\t'"$3"); }
# tc-runtime's checker pool is a CI dial and nothing else. `pnpm tsgo` is the
# native compiler, a Go binary, and on a hosted runner it was killed part way
# through (exit 143 after 4-9 minutes, no log) while the dev box finishes it in
# under a minute. Each checker keeps its own type caches, so memory scales with
# the pool; scripts/ci/battery-plan.sh sets PLAYER_ONE_TSGO_CHECKERS for this lane on a
# runner. The tsgo script itself reads it (`--checkers ${PLAYER_ONE_TSGO_CHECKERS:-1}`),
# so an UNSET run, which is every local run, uses one checker: a default run with
# several peaked at 7.5 GB on the dev box (operator, 2026-10-18). The count of errors
# does not depend on how many checkers found them.
add_tc tc-runtime     runtime             'pnpm tsgo'
# runtime/tsconfig.json's program reaches one module outside runtime/:
# src/gateway/session-reader-contract.test.ts imports the search indexer's
# check-shape.mjs, typed by its check-shape.d.mts (checked 2026-10-16 by
# resolving every relative import in runtime/src and runtime/test).
set_select tc-runtime "roots:runtime/**,services/search-indexer/contracts/**"
add_tc tc-ui           ui                   "npm run typecheck"
set_select tc-ui "roots:$UI_ROOTS"
add_tc tc-tests        platform-tests       "npm run typecheck"
set_select tc-tests "roots:$TESTS_REACH,runtime/package.json,runtime/pnpm-lock.yaml"
add_tc tc-searchidx    services/search-indexer "npm run typecheck"
set_select tc-searchidx "roots:services/search-indexer/**,runtime/package.json,runtime/pnpm-lock.yaml"
# Its own TypeScript, not the borrowed native compiler: the package installs
# alone, and its core is checked without Node types (packages/web-sdk/tsconfig.json).
add_tc tc-web-sdk      packages/web-sdk     "npm run typecheck"
set_select tc-web-sdk "roots:packages/web-sdk/**"

# Some packages are red before anyone arrives. Failing the whole run on a
# pre-existing error teaches people to ignore the run, so each package carries
# an expected error count and a lane fails only when it EXCEEDS it. The counts
# live in a committed file so "known red" is a stated number someone chose,
# not folklore -- and a lane that comes in UNDER its baseline says so, because
# a stale baseline hides regressions just as well as no baseline at all.
# Lane selection. --lanes=a,b runs only those; --skip=a,b runs all but those.
# Added 2026-08-21 when the operator ruled that lanes untouched by a diff need
# not re-run: without it the only way to skip a middle lane was to edit this
# script, and editing it during a freeze dirties the tree, which makes --gate
# refuse to start. A run that skips lanes is never gate evidence on its own --
# the skipped lanes' results must come from a named earlier run, and the
# verdict has to say which sha each row describes.
lane_selected() {
  local name="$1"
  if [ -n "$ONLY_LANES" ]; then
    case ",$ONLY_LANES," in *",$name,"*) ;; *) return 1 ;; esac
  fi
  if [ -n "$SKIP_LANES" ]; then
    case ",$SKIP_LANES," in *",$name,"*) return 1 ;; esac
  fi
  return 0
}

BASELINE_FILE="$ROOT/scripts/typecheck-baseline.txt"
baseline_for() {
  [ -f "$BASELINE_FILE" ] || { echo 0; return; }
  local v
  v=$(grep -E "^$1=" "$BASELINE_FILE" 2>/dev/null | tail -1 | cut -d= -f2)
  echo "${v:-0}"
}

# CHANGED FILES. `--changed-since=<sha>` runs, of each selected lane, only
# what the files changed since <sha> can affect (operator, 2026-10-15: "we
# always seem to test everything, even when it's already passed and nothing
# has changed"). Two stages decide, and every uncertainty resolves to FULL:
#
#   PATH STAGE   scripts/lane-scope.py, from the lane's declaration above and
#                the changed paths alone: full:<reason>, candidate, or
#                skip:<reason>. A skipped lane is UNAFFECTED and runs nothing.
#   GRAPH STAGE  scripts/ci/affected-tests.mjs, for a candidate lane, on the
#                lane's own vitest and import graph: every test (all-affected,
#                run as declared), the affected N of M, or none (UNAFFECTED).
#                If it fails, the lane runs whole. A failure is never a skip.
#
# The list of changed files is $TEST_ALL_CHANGED_FILES when that is set (CI
# computes it once, in the lanes job, and the lane jobs have no history to
# compute it from); otherwise the tracked changes since <sha> in this working
# tree plus untracked files, minus changes of permission bits alone.
#
# UNAFFECTED is not a failure and not "clean": the lane has no result of its
# own here, and its evidence is the run at <sha>. The verdict says so, and
# --gate returns 5 (PARTIAL GATE) for it and for an affected-only lane alike.
declare -A LANE_SCOPE=()
if [ -n "$CHANGED_SINCE" ]; then
  if [ -n "${TEST_ALL_CHANGED_FILES:-}" ]; then
    if [ ! -f "$TEST_ALL_CHANGED_FILES" ]; then
      echo "test-all: TEST_ALL_CHANGED_FILES names no file: ${TEST_ALL_CHANGED_FILES}" >&2
      exit 2
    fi
  elif ! git -C "$ROOT" rev-parse --verify --quiet "${CHANGED_SINCE}^{commit}" >/dev/null; then
    echo "test-all: --changed-since=${CHANGED_SINCE} names no commit this checkout has." >&2
    echo "  A changed-files run needs a base it can read: fetch it, or name a sha that is here." >&2
    exit 2
  fi
fi

# The changed files, into $1.
write_changed_list() {
  if [ -n "${TEST_ALL_CHANGED_FILES:-}" ]; then
    cp "$TEST_ALL_CHANGED_FILES" "$1"
  else
    python3 "$ROOT/scripts/lane-scope.py" changed --root "$ROOT" --since "$CHANGED_SINCE" > "$1"
  fi
}

# Fills LANE_SCOPE from scripts/lane-scope.py for the selected lanes.
#   compute_scopes <changed-list> <hits-out or "">
compute_scopes() {
  local changed="$1" hits="$2" input entry n d c k s out scope
  input="$(mktemp)"
  for entry in "${LANES[@]}" "${TYPECHECKS[@]}"; do
    IFS=$'\t' read -r n d c k s <<<"$entry"
    lane_selected "$n" || continue
    printf '%s\t%s\t%s\t%s\n' "$n" "$d" "$c" "${LANE_SELECT[$n]:-}" >> "$input"
  done
  if ! out="$(python3 "$ROOT/scripts/lane-scope.py" scope --root "$ROOT" --changed "$changed" \
      ${hits:+--hits-out "$hits"} < "$input")"; then
    rm -f "$input"
    echo "test-all: scripts/lane-scope.py failed, so no lane can be narrowed: every lane runs whole." >&2
    for entry in "${LANES[@]}" "${TYPECHECKS[@]}"; do
      IFS=$'\t' read -r n d c k s <<<"$entry"
      LANE_SCOPE["$n"]="full:scope-engine-failed"
    done
    return 0
  fi
  rm -f "$input"
  while IFS=$'\t' read -r n scope; do
    [ -n "$n" ] && LANE_SCOPE["$n"]="$scope"
  done <<<"$out"
}

if [ "$LIST_ONLY" = "1" ]; then
  # Without --changed-since the listing is exactly what it always was: the
  # battery's matrix reads it, and so do the pins.
  list_row() {
    if [ -n "$CHANGED_SINCE" ]; then
      printf '%-20s %-22s %-34s %s\n' "$1" "$2" "$3" "$4"
    else
      printf '%-20s %-22s %s\n' "$1" "$2" "$4"
    fi
  }
  if [ -n "$CHANGED_SINCE" ]; then
    list_changed="$(mktemp)"
    write_changed_list "$list_changed" || { rm -f "$list_changed"; exit 2; }
    compute_scopes "$list_changed" ""
    rm -f "$list_changed"
  fi
  list_row LANE DIR SCOPE COMMAND
  for entry in "${LANES[@]}"; do
    IFS=$'\t' read -r n d c k s <<<"$entry"
    lane_selected "$n" || { list_row "$n" "(SKIPPED)" "-" "$c"; continue; }
    # With --shard the row is the command the run will EVAL, not the declared
    # one: a dry run that disagrees with the run is the defect named below.
    [ -n "$SHARD" ] && c="$(shard_command "$c" "$s")"
    list_row "$n" "$d" "${LANE_SCOPE[$n]:-full:undeclared}" "$c"
  done
  # lane_selected here too. Without it --list printed every typecheck as if it
  # would run while the RUN filters them at :366 -- the dry run disagreeing with
  # the run, and the display being the one that lied. That cost a public
  # withdrawal in the 0.3.175 round: the display was read as evidence the run
  # did not filter typechecks, and it does.
  for entry in "${TYPECHECKS[@]}"; do
    IFS=$'\t' read -r n d c k <<<"$entry"
    lane_selected "$n" || { list_row "$n" "(SKIPPED)" "-" "$c (baseline $(baseline_for "$n"))"; continue; }
    list_row "$n" "$d" "${LANE_SCOPE[$n]:-full:undeclared}" "$c (baseline $(baseline_for "$n"))"
  done
  exit 0
fi

# The graph stage for one candidate lane. Sets SEL_SCOPE (affected, all, none,
# full or failed), SEL_REASON, SEL_N, SEL_M, SEL_BREAKDOWN and SEL_CMD.
#   select_lane <lane> <dir> <declared command>
select_lane() {
  local name="$1" dir="$2" cmd="$3" out rc line reach="" part
  local -a parts
  # The import reach only: a read-only or full-trigger root is the path
  # stage's business, and a test that imports from one is outside the reach.
  IFS=',' read -r -a parts <<<"${LANE_SELECT[$name]#graph:}"
  for part in "${parts[@]}"; do
    case "$part" in read:* | full:*) ;; *) reach="${reach}${reach:+,}${part}" ;; esac
  done
  SEL_SCOPE="failed"
  SEL_REASON="selection-failed"
  SEL_N=""
  SEL_M=""
  SEL_BREAKDOWN=""
  SEL_CMD=""
  local -a selector=(node "$ROOT/scripts/ci/affected-tests.mjs")
  [ -n "$FAKE_SELECTOR" ] && selector=(bash "$FAKE_SELECTOR")
  out="$("${selector[@]}" --root "$ROOT" --lane "$name" --dir "$dir" \
    --command "$cmd" --shard "${SHARD:-1/1}" --changed "$OUT/changed.txt" \
    --reach "$reach" --hits "$OUT/lane-scope-hits.json" \
    --out "$OUT/$name.selection.json" --select-out "$OUT/$name.select-files.json" \
    2>"$OUT/$name.selection.log")"
  rc=$?
  # A reach violation is a warning the job log must carry, not only the file.
  grep -E '^::warning' "$OUT/$name.selection.log" 2>/dev/null
  if [ "$rc" != "0" ]; then
    echo "=== ${name} SELECTION FAILED (exit ${rc}), so the lane runs whole; see ${name}.selection.log ==="
    return 0
  fi
  while IFS= read -r line; do
    case "$line" in
      scope=*) SEL_SCOPE="${line#scope=}" ;;
      reason=*) SEL_REASON="${line#reason=}" ;;
      affected=*) SEL_N="${line#affected=}" ;;
      total=*) SEL_M="${line#total=}" ;;
      breakdown=*) SEL_BREAKDOWN="${line#breakdown=}" ;;
      command=*) SEL_CMD="${line#command=}" ;;
    esac
  done <<<"$out"
  if [ "$SEL_SCOPE" = "affected" ] && [ -z "$SEL_CMD" ]; then
    SEL_SCOPE="failed"
    SEL_REASON="selection-failed"
  fi
}

# A lane with nothing to run: its own log and selection file all the same, so
# an upload and a reader both find the reason where the evidence would be.
#   record_unaffected <lane> <scope> <reason text>
record_unaffected() {
  local name="$1" scope="$2" text="$3"
  printf 'UNAFFECTED: %s\n  scope %s\n  changed since %s; this lane ran nothing, and its evidence is the run at %s.\n' \
    "$text" "$scope" "$CHANGED_SINCE" "$CHANGED_SINCE" > "$OUT/$name.log"
  [ -f "$OUT/$name.selection.json" ] \
    || printf '{"lane":"%s","scope":"%s","since":"%s"}\n' "$name" "$scope" "$CHANGED_SINCE" > "$OUT/$name.selection.json"
  echo "=== ${name} SCOPE:${scope} ==="
  echo "=== ${name} exit=0 UNAFFECTED (${text}) ==="
  results+=("${name}"$'\t'"0"$'\t'"UNAFFECTED (${text})"$'\t'"${scope}")
}

run_all() {
  mkdir -p "$OUT"
  # vitest reads the WORKING TREE, not the commit. A header naming only a sha
  # claims more than the run measured whenever anything is uncommitted -- and on
  # a shared machine that is most of the time. Worse, another session can edit a
  # file WHILE a lane reads it, so the run is not even reproducible from the
  # dirty tree afterwards. So the contamination is named in the header, repeated
  # in the verdict, and in --gate mode refuses to run at all.
  local sha dirty n
  sha=$(git -C "$ROOT" rev-parse --short HEAD)
  dirty=$(git -C "$ROOT" status --porcelain | grep -v "^??" | awk "{print \$2}")
  n=$(printf "%s" "$dirty" | grep -c . || true)
  if [ "${n:-0}" -gt 0 ]; then
    DIRTY_NOTE="tip ${sha} PLUS ${n} uncommitted tracked file(s) -- NOT a reproducible tree"
    if [ "$GATE" = "1" ]; then
      echo "test-all: REFUSING to run as a gate: ${DIRTY_NOTE}"
      echo "$dirty" | sed "s/^/  dirty: /"
      echo "Gate evidence must be reproducible. Commit, stash, or drop --gate."
      return 2
    fi
    echo "test-all: ${DIRTY_NOTE} -> $OUT"
    echo "$dirty" | sed "s/^/  dirty: /"
  else
    DIRTY_NOTE=""
    echo "test-all: ${sha} (clean tree) -> $OUT"
  fi
  local results=()
  local stopped_early=""
  skipped_lanes=""
  if [ -n "$CHANGED_SINCE" ]; then
    if ! write_changed_list "$OUT/changed.txt"; then
      echo "test-all: could not list the files changed since ${CHANGED_SINCE}; refusing rather than guessing."
      return 2
    fi
    compute_scopes "$OUT/changed.txt" "$OUT/lane-scope-hits.json"
    echo "test-all: changed-files run since ${CHANGED_SINCE}: $(grep -cv '^#' "$OUT/changed.txt" || true) changed file(s), listed in $OUT/changed.txt"
    grep '^#force-all:' "$OUT/changed.txt" | sed 's/^/test-all: /'
  fi
  for entry in "${LANES[@]}"; do
    IFS=$'\t' read -r name dir cmd kind shard_how <<<"$entry"
    local lane_scope="" scope_tag="" affected_n=""
    # Graceful stop, checked BETWEEN lanes so a finished lane is never lost.
    # Tonight this had to be done by killing the loop from outside and watching
    # for the lane's exit line, which also threw away the summary table. Anyone
    # can now ask for a clean stop: touch the sentinel and the run ends after
    # the lane in flight, with its results and the summary intact.
    if [ -f "$STOP_FILE" ]; then
      stopped_early="$name"
      echo "=== STOPPING before ${name}: sentinel $STOP_FILE ==="
      break
    fi
    if ! lane_selected "$name"; then
      echo "=== ${name} SKIPPED (lane selection) ==="
      skipped_lanes="${skipped_lanes}${skipped_lanes:+,}${name}"
      continue
    fi
    if [ -n "$CHANGED_SINCE" ]; then
      lane_scope="${LANE_SCOPE[$name]:-full:undeclared}"
      case "$lane_scope" in
        skip:*)
          record_unaffected "$name" "$lane_scope" "${lane_scope#skip:}"
          continue
          ;;
        candidate*)
          select_lane "$name" "$ROOT/$dir" "$cmd"
          case "$SEL_SCOPE" in
            none)
              record_unaffected "$name" "skip:no-affected:0/${SEL_M}" "no affected tests: 0 of ${SEL_M}"
              continue
              ;;
            all) scope_tag="full:all-affected:${SEL_M}/${SEL_M}" ;;
            affected)
              scope_tag="affected:${SEL_N}/${SEL_M}:${SEL_BREAKDOWN}"
              affected_n="$SEL_N"
              ;;
            full) scope_tag="full:${SEL_REASON}" ;;
            *) scope_tag="full:selection-failed" ;;
          esac
          ;;
        *) scope_tag="$lane_scope" ;;
      esac
    fi
    echo "=== ${name} START ==="
    if [ -n "$affected_n" ]; then
      # The selection already is this slice's share, so no shard is applied
      # on top of it (test-parallel ignores its shard env in select mode too).
      cmd="$SEL_CMD"
      echo "=== ${name} AFFECTED ${SEL_N} of ${SEL_M}${SHARD:+ in slice ${SHARD}}: ${name}.selection.json ==="
    elif [ -n "$SHARD" ]; then
      cmd="$(shard_command "$cmd" "$shard_how")"
      echo "=== ${name} SHARD ${SHARD} (${shard_how}): ${cmd} ==="
    fi
    [ -n "$scope_tag" ] && echo "=== ${name} SCOPE:${scope_tag} ==="
    local note
    note=$(lane_note "$name")
    [ -n "$note" ] && echo "=== ${name} ${note} ==="
    ( [ -n "$note" ] && printf '%s\n' "$note"; cd "$ROOT/$dir" && eval "$cmd" ) >"$OUT/$name.log" 2>&1
    local rc=$?
    local forced_rc
    if forced_rc=$(fake_rc_for "$name"); then
      echo "=== ${name}: FAKE EXIT ${forced_rc} (was ${rc}) -- pin run ==="
      rc="$forced_rc"
    fi
    if [ -n "$scope_tag" ] && [ ! -f "$OUT/$name.selection.json" ]; then
      printf '{"lane":"%s","scope":"%s","since":"%s"}\n' "$name" "$scope_tag" "$CHANGED_SINCE" > "$OUT/$name.selection.json"
    fi
    # Counts come from the raw log, summed across every summary a lane prints
    # (runtime's runner emits one per sub-lane; reading only the last reports
    # a single small sub-lane as the whole lane).
    # A build lane prints no test summary, so running it through the summariser
    # would report NO-SUMMARY -- which this script correctly treats as a
    # failure. The exit code IS the verdict here, so say so rather than
    # inventing counts or teaching NO-SUMMARY to mean two different things.
    if [ "${kind:-tests}" = "no-counts" ]; then
      if [ "$rc" = "0" ]; then
        echo "=== ${name} exit=${rc} ok (no test counts) ==="
        results+=("${name}"$'\t'"${rc}"$'\t'"ok (no test counts)"$'\t'"${scope_tag}")
      else
        echo "=== ${name} exit=${rc} FAILED ==="
        results+=("${name}"$'\t'"${rc}"$'\t'"FAILED"$'\t'"${scope_tag}")
      fi
      continue
    fi
    local summary
    summary=$(python3 - "$OUT/$name.log" "$ROOT/scripts/ci/must-run-tests.txt" <<'PY'
import os, re, sys
t = open(sys.argv[1], errors="replace").read()
# STRIP ANSI BEFORE ANYTHING PARSES THIS. vitest colours its summary, so in a
# coloured run the line is "\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[32m13 passed" --
# the label sits behind an escape and the counts behind two more. Every row regex
# below then matches nothing and the lane reports NO-SUMMARY, which is never a
# pass, so a perfectly green lane FAILS ITS JOB. That is what the first CI
# Release battery did: every vitest lane NO-SUMMARY while every typecheck lane
# passed, because the typecheck lanes count `error TS` and never come through here.
#
# Diagnosed wrong once, worth recording: I first blamed indentation and proposed
# `^[ \t]*` in place of `^ +`. Tested against the captured CI line, BOTH fail --
# the leading space was always there. The escape was the whole cause, and the fix
# that "looked right" would have shipped and left CI exactly as broken.
t = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", t)

# MUST-RUN FILES (old tracker #690). A suite that skips itself is neither a pass
# nor a failure: vitest prints a `↓` line, the counts stay green, and the table
# says nothing. For a suite guarding a security boundary that is a lie by
# omission -- three tests proving a credential stays out of a world-readable
# /proc/<pid>/cmdline skipped in EVERY battery run because nothing had installed
# the OS helper, and the lane reported clean each time.
#
# So a named list (scripts/ci/must-run-tests.txt) of files that must never be
# reported as skipped. A hit makes the lane NOT clean and is carried into the
# battery table as NO RESULT -- not green, and not a test failure either, since
# the file did not run and this run says nothing about it.
#
# Matched on the SKIP LINE, which is the only place the fact appears. The real
# thing, from run 33784096559 with the colour already stripped above:
#   ` ↓ src/infra/exec-runtime.identity-argv.test.ts > isolated exec argv (skipped: ...) > ...`
# vitest prints the path relative to its own package, so an entry also matches
# with its first path segment removed.
def _must_run_skipped(text, list_path):
    if not list_path or not os.path.exists(list_path):
        return []
    entries = []
    for raw in open(list_path, errors="replace").read().split("\n"):
        line = raw.strip()
        if line and not line.startswith("#"):
            entries.append(line)
    hit = []
    for entry in entries:
        names = {entry}
        if "/" in entry:
            names.add(entry.split("/", 1)[1])
        for line in text.split("\n"):
            if not any(name in line for name in names):
                continue
            if "↓" in line or "(skipped" in line:
                hit.append(entry.rsplit("/", 1)[-1])
                break
    return hit
must_run = _must_run_skipped(t, sys.argv[2] if len(sys.argv) > 2 else "")
must_run_flag = " MUST-RUN-SKIPPED:" + ",".join(must_run) if must_run else ""

# TIMEOUTS (old tracker #692). A test the runner killed on the clock and a test
# that asserted and failed are different facts, and a table that renders them
# identically loses the second among the first: run 33784096559's auto-reply
# lane had FOUR failing tests, three of them timeouts and one a real assertion
# (#693). Counting them here lets the battery table say which row is which.
#
# The GitHub reporter echoes each failure as a `::error ...::` annotation, so
# the phrase appears twice per test in a CI log and once locally. Excluding the
# annotation lines counts each timeout once in both places -- checked against
# that lane's log: 6 raw occurrences, 3 tests.
timeouts = len([
    line for line in t.split("\n")
    if "Test timed out in" in line and not line.startswith("::")
])
timeout_flag = f" TIMEOUTS:{timeouts}" if timeouts else ""

# Three bugs lived in this block, every one found by READING output rather
# than by anything failing:
#  1. `set(...)` deduplicated summaries, so 54 sub-lanes each reporting
#     "Test Files 1 passed (1)" collapsed to ONE -- a 52-file undercount in
#     the channels lane alone (317 reported, 369 real).
#  2. The pattern required BOTH clauses, so a sub-lane where every file
#     failed ("Test Files 1 failed (1)", no passed clause) was skipped
#     entirely: the all-failed case was invisible.
#  3. Summing every row instead double-counts, because a lane with a single
#     sub-lane echoes its summary (2612 = 2 x 1306).
# test-parallel prints one "done" line per sub-lane, which is the honest
# bound on how many summaries can be real; extras are echoes and arrive last.
# Validated against three logs with known truth: 369, 254, 1306.
# Known residual, stated not hidden: a file retried in an isolated sub-lane is
# counted in both, so `failed` can exceed the number of distinct failing
# files. The FAIL lines are the true list.
sublanes = len(re.findall(r"^\[test-parallel\] done ", t, re.M))
def _rows(label):
    # `skipped` is captured too. It was omitted until 2026-08-31, so every row
    # printed passed+failed and silently dropped the rest: the agents lane read
    # `751/1f` where vitest said `753`, which made a colleague's EXACTLY correct
    # prediction of 753 look like a miss. An instrument that understates is a
    # nuisance; one that discredits a right answer is a defect.
    found = re.findall(
        rf"^ +{label}\s+(?:(\d+) failed)?(?: \| )?(?:(\d+) passed)?(?: \| )?(?:(\d+) skipped)?",
        t, re.M)
    return [r for r in found if r[0] or r[1] or r[2]][: max(1, sublanes)]
fl = _rows("Test Files")
ts = _rows("Tests")
if not fl and not ts:
    # Collecting nothing and printing nothing are different failures. A lane
    # whose path matched no files says so explicitly; only a lane that produced
    # no parseable summary at all is NO-SUMMARY.
    # NO flag appended here, deliberately: `NO-SUMMARY` and `ZERO-COLLECTION`
    # are matched for EQUALITY by this script's verdict loop and by
    # scripts/ci/battery-run-lane.sh's harness/fail split, so a suffix would
    # silently turn a harness fault into an ordinary failure. Both states
    # already fail the lane, and neither can carry a trustworthy skip reading.
    print("ZERO-COLLECTION" if re.search(r"No test files found", t, re.I) else "NO-SUMMARY")
else:
    fp = sum(int(b) for _, b, _ in fl if b); ff = sum(int(a) for a, _, _ in fl if a)
    fs = sum(int(c) for _, _, c in fl if c)
    tp = sum(int(b) for _, b, _ in ts if b); tf = sum(int(a) for a, _, _ in ts if a)
    tss = sum(int(c) for _, _, c in ts if c)
    zero = len(re.findall(r"\(0 test\)", t))
    # SUB-LANES, and TRUNCATED when one of them failed. test-parallel returns
    # early on a non-zero sub-lane (scripts/test-parallel.mjs, `if (code !== 0)
    # return code`), so the sub-lanes after it are never scheduled -- and the
    # lane's file and test counts then describe only the part that ran. Gate 1
    # on 2026-08-22 reported `files 1327/3f tests 11874/3f` from ONE sub-lane of
    # fifteen, and nothing in the line said so. The count is printed every run
    # so a drop from 15 to 1 is visible even without knowing the expected total,
    # which the log cannot state after an early return.
    failed_sub = len(re.findall(r"^\[test-parallel\] done .* code=[1-9]", t, re.M))
    extra = f" SUB-LANES:{sublanes}" if sublanes else ""
    if failed_sub:
        # NOT "TRUNCATED". test-parallel returns early on a failing sub-lane
        # (scripts/test-parallel.mjs:1409), so later sub-lanes never START --
        # and it never prints how many it PLANNED, so the log cannot tell a
        # genuine truncation from a last-sub-lane failure where nothing was
        # lost. Claiming TRUNCATED was wrong on 2026-08-31: runtime-unit
        # carried the flag while printing a complete summary with a duration.
        # State the fact and the risk; the certainty needs test-parallel to
        # announce its plan, which is runtime's script, not this one.
        extra += " MAYBE-TRUNCATED"
    fsk = f"/{fs}s" if fs else ""
    tsk = f"/{tss}s" if tss else ""
    print(f"files {fp}/{ff}f{fsk} tests {tp}/{tf}f{tsk}"
          + (f" ZERO-TEST:{zero}" if zero else "") + extra + timeout_flag + must_run_flag)
PY
)
    if [ -n "$SHARD" ] && [ "$summary" = "ZERO-COLLECTION" ]; then
      echo "=== ${name} SHARD ${SHARD} collected no files: an empty slice is a harness fault, not a lane with no tests ==="
      summary="NO-SUMMARY"
    fi
    if [ -n "$affected_n" ]; then
      # An affected run was handed N >= 1 files. Collecting none of them is a
      # harness fault however the lane is cut, and collecting fewer than N
      # means a selected file never ran: not clean.
      if [ "$summary" = "ZERO-COLLECTION" ]; then
        echo "=== ${name} collected none of the ${affected_n} selected files: a harness fault, not a lane with no tests ==="
        summary="NO-SUMMARY"
      elif [ "$summary" != "NO-SUMMARY" ]; then
        local counted
        counted="$(printf '%s' "$summary" | sed -nE 's#^files ([0-9]+)/([0-9]+)f(/([0-9]+)s)?.*#\1 \2 \4#p' \
          | awk '{ print $1 + $2 + ($3 == "" ? 0 : $3) }')"
        if [ -n "$counted" ] && [ "$counted" != "$affected_n" ]; then
          summary="${summary} SELECTION-MISMATCH:${counted}/${affected_n}"
        fi
      fi
    fi
    echo "=== ${name} exit=${rc} ${summary} ==="
    results+=("${name}"$'\t'"${rc}"$'\t'"${summary}"$'\t'"${scope_tag}")
  done

  for entry in "${TYPECHECKS[@]}"; do
    IFS=$'\t' read -r name dir cmd kind <<<"$entry"
    if [ -f "$STOP_FILE" ]; then
      stopped_early="${stopped_early:-$name}"
      echo "=== STOPPING before ${name}: sentinel $STOP_FILE ==="
      break
    fi
    if ! lane_selected "$name"; then
      echo "=== ${name} SKIPPED (lane selection) ==="
      skipped_lanes="${skipped_lanes}${skipped_lanes:+,}${name}"
      continue
    fi
    local tc_scope=""
    if [ -n "$CHANGED_SINCE" ]; then
      tc_scope="${LANE_SCOPE[$name]:-full:undeclared}"
      case "$tc_scope" in
        skip:*)
          record_unaffected "$name" "$tc_scope" "${tc_scope#skip:}"
          continue
          ;;
        # A type-check checks a whole program, so there is no subset of it
        # to run: anything not skipped runs whole.
        candidate*) tc_scope="full:typecheck-is-whole" ;;
      esac
    fi
    echo "=== ${name} START ==="
    [ -n "$tc_scope" ] && echo "=== ${name} SCOPE:${tc_scope} ==="
    ( cd "$ROOT/$dir" && eval "$cmd" ) >"$OUT/$name.log" 2>&1
    local rc=$? errs base verdict
    local forced_rc
    if forced_rc=$(fake_rc_for "$name"); then
      echo "=== ${name}: FAKE EXIT ${forced_rc} (was ${rc}) -- pin run ==="
      rc="$forced_rc"
    fi
    # NOT `|| echo 0`: grep -c PRINTS 0 and EXITS 1 when nothing matches, so the
    # fallback appends a second line and errs becomes "0\n0", which then fails
    # every integer comparison below with "integer expression expected" -- i.e.
    # the clean case is the one that breaks. Caught by reading the measurement
    # output rather than by the script complaining.
    errs=$(grep -cE "error TS[0-9]+" "$OUT/$name.log" 2>/dev/null)
    errs=${errs:-0}
    base=$(baseline_for "$name")
    if [ "$errs" -gt "$base" ]; then
      verdict="NEW ERRORS (${errs} > baseline ${base})"
    elif [ "$errs" -lt "$base" ]; then
      verdict="improved (${errs} < baseline ${base}) -- lower the baseline"
    elif [ "$base" != "0" ]; then
      verdict="known-red, unchanged (${errs} pre-existing)"
    else
      verdict="clean"
    fi
    echo "=== ${name} exit=${rc} ${verdict} ==="
    results+=("${name}"$'\t'"${rc}"$'\t'"${verdict}"$'\t'"${tc_scope}")
  done

  echo
  echo "================ test-all summary ================"
  printf '%-20s %-5s %s\n' LANE EXIT COUNTS
  local failed=0
  local zerocoll=""
  local truncated=""
  local mustrun=""
  local unaffected=""
  local affected_only=""
  for r in "${results[@]}"; do
    IFS=$'\t' read -r n rc s sc <<<"$r"
    if [ -n "${sc:-}" ]; then
      printf '%-20s %-5s %s  [SCOPE:%s]\n' "$n" "$rc" "$s" "$sc"
    else
      printf '%-20s %-5s %s\n' "$n" "$rc" "$s"
    fi
    # A changed-files run's two partial states. Neither is a failure, and
    # neither is "clean" on its own: the verdict names them and the run they
    # stand on.
    case "$s" in UNAFFECTED*) unaffected="${unaffected:+$unaffected }$n" ;; esac
    case "${sc:-}" in affected:*) affected_only="${affected_only:+$affected_only }$n" ;; esac
    # Fewer files counted than were selected: a selected file never ran.
    case "$s" in
      *SELECTION-MISMATCH:*)
        mm="${s##*SELECTION-MISMATCH:}"
        mm="${mm%% *}"
        [ "${mm%/*}" -lt "${mm#*/}" ] 2>/dev/null && failed=1
        ;;
    esac
    case "$n" in
      tc-*)
        # A known-red typecheck exits non-zero by definition, so its exit code
        # cannot be the verdict -- only crossing its own baseline is.
        case "$s" in *"NEW ERRORS"*) failed=1 ;; esac
        ;;
      *)
        # A test lane is a problem if it exited non-zero OR printed no summary
        # at all. The second case is the one a grep-based summariser reports as
        # success.
        [ "$rc" != "0" ] && failed=1
        [ "$s" = "NO-SUMMARY" ] && failed=1
        # Not a failure -- a lane can legitimately have no tests yet -- but it
        # is NOT "clean" either, and the verdict must not say so. Collected in
        # full and named below, because the first version of this printed
        # "all lanes clean" over a lane that had collected nothing, which is the
        # same silent pass the per-lane split was built to remove.
        [ "$s" = "ZERO-COLLECTION" ] && zerocoll="${zerocoll:+$zerocoll }$n"
        # A truncated lane measured less than it looks like it measured. It is
        # its own state beside ZERO-COLLECTION and NO-SUMMARY: usually the lane
        # is already red (the sub-lane that failed is why it stopped), but the
        # verdict must never call a short lane clean.
        case "$s" in *TRUNCATED*) truncated="${truncated:+$truncated }$n" ;; esac
        # A must-run file that SKIPPED. Neither a pass nor a failure: the file
        # did not run, so this lane has NO RESULT for it. Failing the lane is
        # the point -- a green row over a silently absent security boundary is
        # the state #690 was opened about.
        case "$s" in
          *MUST-RUN-SKIPPED:*)
            failed=1
            mustrun="${mustrun:+$mustrun }${n}(${s##*MUST-RUN-SKIPPED:})"
            ;;
        esac
        ;;
    esac
  done
  echo "logs: $OUT"
  # The launch-time check says what tree we STARTED on. It cannot see a commit
  # or an edit that lands while lanes are running -- which happened on the
  # 2026-08-20 gate run, leaving a header that read "(clean tree)" over a tree
  # that had moved four commits underneath it. A guard that looks once
  # describes the tree you started with, not the tree you tested.
  local sha_end dirty_end n_end
  sha_end=$(git -C "$ROOT" rev-parse --short HEAD)
  # CONTENT changes only set drift. A MODE-only change (git reports `M` for a
  # chmod) cannot alter what a lane compiled or executed, and pnpm chmods files
  # at install: on a fileMode-aware checkout that made every CI job print DRIFT
  # and "NOT GATE EVIDENCE" over a run whose tree never moved. `git diff
  # --numstat` prints `0\t0` for a mode-only change, which is the discriminator.
  #
  # Mode changes are still PRINTED, deliberately. They are not always inert -- an
  # exec bit matters to a script that gets exec'd -- so the run says so and lets
  # a reader judge, rather than either voiding the table or hiding the fact.
  dirty_end=$(git -C "$ROOT" diff HEAD --numstat 2>/dev/null \
    | awk '$1 != "0" || $2 != "0" {print $3}')
  n_end=$(printf "%s" "$dirty_end" | grep -c . || true)
  mode_only=$(git -C "$ROOT" diff HEAD --numstat 2>/dev/null \
    | awk '$1 == "0" && $2 == "0" {print $3}')
  n_mode=$(printf "%s" "$mode_only" | grep -c . || true)
  if [ "$sha_end" != "$sha" ] || [ "${n_end:-0}" -gt 0 ]; then
    echo "DRIFT: tree at launch ${sha}, at finish ${sha_end}"
    [ "$sha_end" != "$sha" ] && git -C "$ROOT" log --oneline "${sha}..${sha_end}" | sed "s/^/  commit: /"
    [ "${n_end:-0}" -gt 0 ] && echo "$dirty_end" | sed "s/^/  dirty at finish: /"
    [ "${n_mode:-0}" -gt 0 ] && echo "  mode-only at finish (does NOT set drift): ${n_mode} file(s)"
    echo "DRIFT: lanes did not all read the same tree -- results are per-lane true, not single-sha"
    drifted=1
  fi
  if [ "${n_mode:-0}" -gt 0 ] && [ "${n_end:-0}" -eq 0 ] && [ "$sha_end" = "$sha" ]; then
    echo "MODE-ONLY: ${n_mode} file(s) differ by permission bits only; content and HEAD unchanged, so this is NOT drift"
  fi
  [ -n "${mustrun:-}" ] && echo "MUST-RUN SKIPPED: ${mustrun} -- named in scripts/ci/must-run-tests.txt. Those files did not run, so this run has NO RESULT for them; it is not evidence they pass."
  [ -n "${skipped_lanes:-}" ] && echo "SKIPPED LANES: ${skipped_lanes} -- their results must come from a named earlier run; this run does not cover them"
  [ -n "${stopped_early:-}" ] && echo "STOPPED EARLY: sentinel honoured before lane ${stopped_early} -- PARTIAL run, not gate evidence"
  # Repeated here on purpose: a reader who scrolled past the header must not be
  # able to bank this as a clean-tree result.
  [ -n "${DIRTY_NOTE:-}" ] && echo "TREE: ${DIRTY_NOTE} -- triage only, NOT gate evidence"
  if [ "$GATE" = "1" ] && [ "${drifted:-0}" != "0" ]; then
    echo "RESULT: NOT GATE EVIDENCE -- the tree moved during the run (see DRIFT above)"
    return 3
  fi
  # FAILURE BEATS PARTIAL (operator ruling, 2026-09-03). This block used to
  # return PARTIAL before it looked at `failed`, so a run that both skipped lanes
  # AND had a genuinely failing lane exited 5. In a per-job CI matrix every job
  # skips every other lane, so EVERY job exited 5 whatever its own lane did. The
  # table always showed the lane's exit, so no reader was misled -- but the exit
  # code has to tell the truth on its own, because something will key on it.
  # PARTIAL now means only "everything that ran passed, but not everything ran".
  #
  # NOTE a baseline-met typecheck lane does NOT reach here: `failed` is set for a
  # tc lane only on NEW ERRORS (see the tc loop), so tc-tests sitting at its
  # known 23 is not a failure and a full battery does not become NOT CLEAN.
  if [ "$failed" != "0" ]; then
    echo "RESULT: NOT CLEAN -- see the lanes above with a non-zero exit or NO-SUMMARY"
    [ -n "${skipped_lanes:-}" ] && echo "  (lanes were also skipped: ${skipped_lanes} -- so this is not a full run either)"
    return 1
  fi
  if [ "$GATE" = "1" ] && [ -n "${skipped_lanes:-}" ]; then
    echo "RESULT: PARTIAL GATE -- lanes skipped by selection (${skipped_lanes}); combine with a named earlier run and state both shas"
    return 5
  fi
  if [ "$GATE" = "1" ] && [ -n "${unaffected}${affected_only}" ]; then
    echo "RESULT: PARTIAL GATE -- changed-files run since ${CHANGED_SINCE}: UNAFFECTED ${unaffected:-none}; AFFECTED-ONLY ${affected_only:-none}. Combine with the run at ${CHANGED_SINCE} and state both shas"
    return 5
  fi
  if [ "$GATE" = "1" ] && [ -n "${stopped_early:-}" ]; then
    echo "RESULT: NOT GATE EVIDENCE -- run stopped early, lanes were skipped"
    return 3
  fi
  # A stopped run must never say "clean". It skipped lanes; what it did not run
  # cannot have passed. Caught by testing this very sentinel: the first version
  # printed "all lanes clean" after running ZERO lanes -- the same defect this
  # script exists to prevent, written into the fix for it.
  if [ -n "${stopped_early:-}" ]; then
    echo "RESULT: PARTIAL -- lanes that RAN are clean; lanes after ${stopped_early} were skipped and are UNKNOWN"
    return 4
  fi
  if [ -n "$truncated" ]; then
    echo "RESULT: NOT CLEAN -- TRUNCATED lanes measured only part of themselves: ${truncated} (a sub-lane failed, so the rest were never scheduled)"
    return 1
  fi
  # A changed-files run that left lanes out, or ran part of them, never says
  # "all lanes clean": what it did not run has no result of its own here.
  if [ -n "${unaffected}${affected_only}" ]; then
    echo "RESULT: clean for what ran -- UNAFFECTED (evidence is ${CHANGED_SINCE}): ${unaffected:-none}; AFFECTED-ONLY: ${affected_only:-none}"
    [ -n "$zerocoll" ] && echo "  and COLLECTED NOTHING: ${zerocoll} -- a path matching no test files is a coverage gap, not a pass"
    return 0
  fi
  if [ -n "$zerocoll" ]; then
    echo "RESULT: lanes clean, but COLLECTED NOTHING: ${zerocoll} -- a path matching no test files is a coverage gap, not a pass"
    return 0
  fi
  echo "RESULT: all lanes clean"
  return 0
}

if [ "$USE_LOCK" = "1" ]; then
  # FAIL CLOSED. This gate used to read `[ -x "$LOCK" ]`, so a lock helper that
  # was missing or merely not marked executable made the whole condition false
  # and dropped through to an UNLOCKED full run, silently. Both halves of that
  # happen here: core.fileMode=false on this box, so the working-tree exec bit
  # is not reliable, and .local/ is gitignored, so a fresh checkout (or a /tmp
  # wipe after a restart) can have no lock.sh at all.
  #
  # Proven, not argued: with $LOCK pointed at a non-executable file, the old
  # gate exited 4 having run lanes with the helper invoked ZERO times.
  if [ ! -f "$LOCK" ]; then
    echo "test-all: REFUSING to run: no lock helper at $LOCK" >&2
    echo "  This box is shared with other agents and heavy suites collide." >&2
    echo "  Restore scripts/lock.sh, or point TEST_ALL_LOCK at it." >&2
    echo "  --no-lock is ONLY correct when you already hold the test-runner lock." >&2
    exit 6
  fi
  export TEST_ALL_OUT="$OUT"
  # Invoked through `bash` rather than executed directly, so the exec bit stops
  # being load-bearing at all.
  # EVERY flag must survive the re-exec. This used to forward only --no-lock and
  # --with-e2e, so --lanes=, --skip= and --gate were silently DROPPED whenever
  # the lock was taken -- which is the normal path. Two consequences, both
  # observed: `--lanes=runtime-browser` quietly ran the entire suite, and
  # `--gate` lost its dirty-tree refusal, so the guard was off exactly when it
  # mattered. A flag that is accepted and then discarded is worse than one that
  # is rejected.
  fwd=(--no-lock)
  [ "$WITH_E2E" = "1" ] && fwd+=(--with-e2e)
  [ "$GATE" = "1" ] && fwd+=(--gate)
  [ -n "$ONLY_LANES" ] && fwd+=("--lanes=$ONLY_LANES")
  [ -n "$SKIP_LANES" ] && fwd+=("--skip=$SKIP_LANES")
  [ -n "$SHARD" ] && fwd+=("--shard=$SHARD")
  [ -n "$CHANGED_SINCE" ] && fwd+=("--changed-since=$CHANGED_SINCE")
  LOCK_DESC="test-all: full local suite"
  [ -n "$ONLY_LANES" ] && LOCK_DESC="test-all: lanes=$ONLY_LANES"
  [ -n "$SKIP_LANES" ] && LOCK_DESC="$LOCK_DESC skip=$SKIP_LANES"
  [ -n "$SHARD" ] && LOCK_DESC="$LOCK_DESC shard=$SHARD"
  [ -n "$CHANGED_SINCE" ] && LOCK_DESC="$LOCK_DESC changed-since=$CHANGED_SINCE"
  [ "$GATE" = "1" ] && LOCK_DESC="$LOCK_DESC (gate)"
  exec bash "$LOCK" run test-runner "$LOCK_DESC" -- bash "${BASH_SOURCE[0]}" "${fwd[@]}"
  # Reached only if exec itself failed to replace this process. Never fall
  # through to run_all from here: that is the bug this block exists to close.
  echo "test-all: REFUSING to run: could not exec the lock helper at $LOCK" >&2
  exit 6
fi

run_all
