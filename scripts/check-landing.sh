#!/usr/bin/env bash
#
# The one command to run before landing runtime or platform-test code.
#
#   scripts/check-landing.sh [path ...]          check the paths you changed
#   scripts/check-landing.sh --since <rev>       or everything changed since <rev>
#   scripts/check-landing.sh --list [...]        say what would run, run nothing
#
# With no path and no --since it reads everything that differs from origin/main,
# uncommitted and untracked files included. This tree is shared, so that can
# hold another session's work: name your own paths when others are working here.
#
# WHY IT EXISTS. `vitest related` follows imports, and the reds that come back
# battery after battery read the tree instead: the boundary checks and the tests
# that walk the source. The v4.0.18 tag battery (run 41521990877) failed on six
# of them, every one new code that landed unchecked, and a list of steps in
# AGENTS.md had not stopped that (operator, 2026-11-03: one command, before
# landing, rather than a hook on every commit).
#
# WHAT IT RUNS, every step even after one fails:
#   lint               oxlint --type-aware --type-check on the changed runtime
#                      files: the lint rules and the compiler's own errors.
#                      Without --type-check a type error passed here and stopped
#                      the mai deploy of ac3f6c3ad4 at the host's tsgo (2026-11-09)
#   boundaries         pnpm --dir runtime check:boundaries, when runtime/ changed:
#                      the runtime's `check` chain, its generator checks (the
#                      RPC reference page's among them) and boundary guards
#   plugin-sdk-dts     the plugin SDK's declaration build (build:plugin-sdk:dts,
#                      into a scratch folder), when runtime source or its
#                      TypeScript config changed. It runs TypeScript 5.9, where
#                      tsgo and the lint run 7, and it emits declarations, so it
#                      fails on what they pass: four `for await` loops over a
#                      fetch body stopped the runtime build on main (2026-11-17).
#                      Skipped only when run-on's dist build already built this
#                      clean HEAD:runtime tree (RUN_ON_DIST_TREE)
#   whole-tree tests   the tests scripts/lane-scope.py says name, walk or build a
#                      path to a changed file: the battery's own rules, so this
#                      is not a list to keep up to date. With them, the changed
#                      test files and the PINS below, which import what they
#                      check, so the rules do not find them
#   boot canaries      for a change to what a gateway boot runs (gateway boot,
#                      the core tool registry, config loading and defaults:
#                      BOOT_PATHS), the tests that boot one and check what it did
#                      (BOOT_CANARIES), in the whole-tree step. They import what
#                      they check, so the rules never select them, and two reds
#                      reached main that way, first seen by the battery's gateway
#                      lanes (A-1125-33, 25 Nov 2026: #228's first-start config
#                      write broke the wizard test, and a tool factory count was
#                      left stale)
#   CI tests           each listed CI platform test (CI_TESTS) only when a path
#                      it reads changed (CI_TEST_PATHS_JSON): they walk the
#                      repository, so the rules select them for every change
#
# WHAT IT LEAVES OUT. `vitest related`, which stays its own step (AGENTS.md): on a
# widely imported module it selects most of the runtime, and in this script it held
# the shared lock for 48 minutes on one file. The whole-package type-check (the lint step type-checks only the changed files; not on
# this box), whole lanes, and e2e. A change that makes a battery lane run whole (a
# manifest, a config, a file the runtime reads from disk) cannot be narrowed by the
# rules, so this says so and adds FALLBACK_TESTS below to what the rules select for
# the other paths. UI changes keep their own
# checks (AGENTS.md).
#
# It takes the test-runner lock itself, and no step runs past its limit
# (STEP_LIMIT, or WHOLE_TREE_LIMIT for the two whole-tree steps), so it holds the
# lock for minutes. Exit 0 means every step passed. A step that fails prints the
# tail of its log as well, since a runner's container takes the log with it.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEST_ALL="$ROOT/scripts/test-all.sh"
SCOPE="$ROOT/scripts/lane-scope.py"

# Every runtime change runs these: they pin a whole list (the tools an agent is
# offered), and they see a new entry through an import, not a walk.
PINS=(
  'platform-tests/unit/agent-tool-reachability-inventory.test.ts'
  'platform-tests/unit/tool-registry-advertised-list.test.ts'
)
# Every runtime change runs this too: it pins the core registration surface (the methods and the tool factories) by
# import, as the PINS above do, and a factory removed without its count reached main (A-1125-33).
RUNTIME_PINS=(
  'runtime/src/gateway/player-one-registrations/install.test.ts'
)
# What a gateway boot runs: a change here adds BOOT_CANARIES to the whole-tree tests. Narrow on purpose: `vitest
# related` on these files selects most of src/gateway, the cost that keeps `related` out of this script.
BOOT_PATHS='^runtime/src/(gateway/(server\.impl|server-startup[^/]*|server-lanes|boot|boot-jobs|turn-limit-seed)\.ts|gateway/player-one-registrations/[^/]+\.(ts|json)|config/(io|mutate|defaults|config|schema|zod-schema[^/]*|types\.[^/]+|agent-limits)\.ts)$'
# The tests that boot a gateway and check what it did: the wizard's config write over ws, and the core registration
# surface. A gateway test boots fully unless it opts into the minimal boot (canon/test-gateway-mode.ts).
BOOT_CANARIES=(
  'runtime/src/gateway/gateway.test.ts'
  'runtime/src/gateway/player-one-registrations/install.test.ts'
)
# The whole-tree tests to add when the rules cannot narrow a lane.
FALLBACK_TESTS=(
  'runtime/*.guard.test.ts'
  'runtime/*.one-owner.test.ts'
  'runtime/*.platform-codes.test.ts'
  'runtime/src/backup/census.test.ts'
)
STEP_LIMIT=15m
# The whole-tree steps run the most CPU time: a change to the system-entry catalogue gives runtime-whole-tree 227 files,
# 2,300 to 3,600 cpu-seconds, which a 2.6-cpu build slot cannot finish in 15 minutes (it stopped at 900 s five times
# on 25 Nov 2026, with no verdict; about 23 minutes at the worst load seen). CHECK_LANDING_WHOLE_TREE_LIMIT overrides it.
WHOLE_TREE_LIMIT="${CHECK_LANDING_WHOLE_TREE_LIMIT:-30m}"
unset LIMIT_FOR_STEP   # set only by the calls below, never by the caller's environment
# How much of a failed step's log is printed with its verdict.
FAIL_TAIL=40
CI_TESTS=(
  unit/ci-battery-workflow.test.ts
  unit/ci-lane-scope.test.ts
  unit/ci-affected-tests.test.ts
)
# Per-test repo paths each CI test reads (exact paths or lane-scope globs, repo-relative).
# check-landing runs only the CI tests whose listed paths intersect the changed files;
# platform-tests/unit/check-landing.test.ts guards that no CI test reads outside its list.
read -r -d '' CI_TEST_PATHS_JSON <<'CI_PATHS_EOF' || true
{
  "unit/ci-battery-workflow.test.ts": [
    ".github/workflows/*.yml",
    ".github/workflows/*.yaml",
    "scripts/test-all.sh",
    "scripts/lane-scope.py",
    "scripts/typecheck-baseline.txt",
    "scripts/boot-matrix/run.sh",
    "scripts/ci/battery-artefacts.sh",
    "scripts/ci/battery-bases.py",
    "scripts/ci/battery-changes.sh",
    "scripts/ci/battery-matrix.sh",
    "scripts/ci/battery-plan.sh",
    "scripts/ci/battery-run-lane.sh",
    "scripts/ci/battery-summary.sh",
    "scripts/ci/install-runtime-principal.sh",
    "scripts/ci/must-run-tests.txt",
    "runtime/package.json",
    "runtime/scripts/run-check-boundaries.mjs",
    "runtime/scripts/runtime-principal.sh",
    "runtime/test/helpers/timeout-scale.ts",
    "runtime/vitest.e2e.config.ts",
    "fixtures/a2a-peer/package-lock.json",
    "packages/web-sdk/package-lock.json",
    "platform-tests/unit/ci-battery-workflow.test.ts",
    "platform-tests/helpers/battery-env.ts"
  ],
  "unit/ci-lane-scope.test.ts": [
    "scripts/test-all.sh",
    "scripts/lane-scope.py",
    "scripts/ci/opaque-edges.json",
    "runtime/package.json",
    "runtime/scripts/*.mjs",
    "runtime/scripts/*.ts",
    "runtime/scripts/*.js",
    "platform-tests/unit/ci-lane-scope.test.ts",
    "platform-tests/helpers/battery-env.ts"
  ],
  "unit/ci-affected-tests.test.ts": [
    "scripts/ci/affected-tests.mjs",
    "scripts/test-all.sh",
    "scripts/lane-scope.py",
    "scripts/ci/opaque-edges.json",
    "scripts/ci/must-run-tests.txt",
    "platform-tests/fixtures/affected-tests/**",
    "platform-tests/unit/ci-affected-tests.test.ts",
    "platform-tests/helpers/battery-env.ts"
  ]
}
CI_PATHS_EOF

SINCE=""
LIST=0
PATHS=()
ARGS=("$@")
while [ $# -gt 0 ]; do
  case "$1" in
    --since)
      SINCE="${2:?--since needs a revision}"
      shift 2
      ;;
    --list)
      LIST=1
      shift
      ;;
    -h | --help)
      sed -n '2,/^# It takes the test-runner lock/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*)
      echo "check-landing: unknown argument: $1" >&2
      exit 2
      ;;
    *)
      PATHS+=("$1")
      shift
      ;;
  esac
done
if [ -n "$SINCE" ] && [ "${#PATHS[@]}" -gt 0 ]; then
  echo "check-landing: name paths or --since, not both." >&2
  exit 2
fi

# Opt-in lock wrapper for shared machines (CHECK_LANDING_LOCK or TEST_ALL_LOCK).
# If a lock helper is named, fail closed when it is missing; when unset,
# single-user checkouts run unlocked.
if [ "$LIST" = 0 ] && [ -z "${CHECK_LANDING_LOCKED:-}" ]; then
  CHECK_LOCK="${CHECK_LANDING_LOCK:-${TEST_ALL_LOCK:-}}"
  if [ -n "$CHECK_LOCK" ]; then
    if [ ! -f "$CHECK_LOCK" ]; then
      echo "check-landing: REFUSING to run: no lock helper at $CHECK_LOCK" >&2
      exit 6
    fi
    CHECK_LANDING_LOCKED=1 exec bash "$CHECK_LOCK" run --for 20 test-runner "check-landing" -- \
      bash "${BASH_SOURCE[0]}" ${ARGS[@]+"${ARGS[@]}"}
  fi
fi

WORK="$ROOT/.local/tmp/check-landing-$(date -u +%Y%m%dT%H%M%SZ)-$$"
mkdir -p "$WORK"
CHANGED="$WORK/changed.txt"
[ "$LIST" = 0 ] || trap 'rm -rf "$WORK"' EXIT

if [ "${#PATHS[@]}" -gt 0 ]; then
  for path in "${PATHS[@]}"; do
    # Relative to the repository, wherever this was started from.
    path="$(realpath -m --relative-to="$ROOT" "$path")"
    echo "$path" >> "$CHANGED"
    [ -e "$ROOT/$path" ] || echo "#deleted: $path" >> "$CHANGED"
  done
else
  python3 "$SCOPE" changed --root "$ROOT" --since "${SINCE:-origin/main}" > "$CHANGED" || exit 2
fi

# Prose is nobody's landing check. lane-scope's own list of what is prose, because
# its reference rule reads a name like AGENTS.md as a reason to run every test that
# mentions the workspace file of that name.
python3 - "$SCOPE" "$CHANGED" <<'EOF'
import importlib.util, sys

scope_path, changed_path = sys.argv[1:]
spec = importlib.util.spec_from_file_location("lane_scope", scope_path)
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)
lines = open(changed_path, encoding="utf-8").read().splitlines()
def prose(path):
    return scope.matches_any(path, scope.DOC_GLOBS) and not scope.matches_any(path, scope.NOT_DOC_GLOBS)
kept = [l for l in lines if not prose(l[len("#deleted: "):] if l.startswith("#deleted: ") else l)]
open(changed_path, "w", encoding="utf-8").write("".join(l + "\n" for l in kept))
EOF
[ $? -eq 0 ] || exit 2

# The two packages' reach, read from test-all.sh: the lanes' own, not a copy.
eval "$(grep -E '^(RUNTIME_REACH|TESTS_REACH)=' "$TEST_ALL")"
printf 'runtime-unit\truntime\tpnpm vitest run --config vitest.config.ts\tgraph:%s\ntests-unit\tplatform-tests\tnpm run test:unit\tgraph:%s\n' \
  "$RUNTIME_REACH" "$TESTS_REACH" > "$WORK/lanes.tsv"
python3 "$SCOPE" scope --root "$ROOT" --changed "$CHANGED" --hits-out "$WORK/hits.json" \
  < "$WORK/lanes.tsv" > "$WORK/scopes.tsv" || exit 2

# A lane the rules cannot narrow reports no hits at all. So, lane by lane, the
# path that made the lane whole is set aside and the rules are asked again about
# the rest, until the lane is narrowed or nothing more can be set aside: the
# named tests are then added to what the rules select for the other paths, never
# run in place of it. Per lane, because a path is whole for one lane and
# narrowable for another (a Dockerfile, a script). On 2026-11-11 an asset named
# among source paths ran 29 tests where the source paths alone select 82, and the
# guard that walks every file under runtime/src was not among the 29: it went
# red on main.
python3 - "$SCOPE" "$ROOT" "$CHANGED" "$WORK" <<'EOF'
import json, re, subprocess, sys

scope, root, changed_path, work = sys.argv[1:]
lane_lines = {line.split("\t", 1)[0]: line for line in open(f"{work}/lanes.tsv", encoding="utf-8") if line.strip()}
changed = open(changed_path, encoding="utf-8").read().splitlines()
first = dict(line.split("\t", 1) for line in open(f"{work}/scopes.tsv", encoding="utf-8").read().splitlines())
merged = json.load(open(f"{work}/hits.json", encoding="utf-8"))
WHOLE = re.compile(r"full:[a-z-]+=(\S+)$")

def token_of(line):
    # As lane-scope writes a path into a scope reason: one whitespace-free token.
    path = line[len("#deleted: "):] if line.startswith("#deleted: ") else line
    return re.sub(r"\s+", "_", path.strip())

for lane, verdict in first.items():
    lines = changed
    # One path is named per round, so at most one round per path.
    for _ in range(len(changed)):
        named = WHOLE.match(verdict)
        kept = [line for line in lines if named and token_of(line) != named.group(1)]
        if not kept or len(kept) == len(lines):
            break
        lines = kept
        narrowable = f"{work}/narrowable-{lane}.txt"
        with open(narrowable, "w", encoding="utf-8") as fh:
            fh.writelines(line + "\n" for line in lines)
        hits_out = f"{work}/hits-{lane}.json"
        try:
            out = subprocess.run(
                ["python3", scope, "scope", "--root", root, "--changed", narrowable, "--hits-out", hits_out],
                input=lane_lines[lane], capture_output=True, text=True, check=True,
            )
        except subprocess.CalledProcessError as error:
            sys.stderr.write(error.stderr or "")
            raise SystemExit(2)
        verdict = out.stdout.strip().split("\t", 1)[1]
        into = merged.setdefault(lane, {})
        for key, files in (json.load(open(hits_out, encoding="utf-8")).get(lane) or {}).items():
            if isinstance(files, list) and isinstance(into.get(key, []), list):
                into[key] = sorted(set(into.get(key, [])) | set(files))
with open(f"{work}/hits.json", "w", encoding="utf-8") as fh:
    json.dump(merged, fh, indent=1, sort_keys=True)
EOF
[ $? -eq 0 ] || exit 2

# One list per line of what to run, from the changed files and the rules' hits.
python3 - "$SCOPE" "$ROOT" "$CHANGED" "$WORK" "$BOOT_PATHS" "$CI_TEST_PATHS_JSON" "${#CI_TESTS[@]}" "${CI_TESTS[@]}" "${#PINS[@]}" "${PINS[@]}" "${#RUNTIME_PINS[@]}" "${RUNTIME_PINS[@]}" "${#BOOT_CANARIES[@]}" "${BOOT_CANARIES[@]}" "${FALLBACK_TESTS[@]}" <<'EOF'
import importlib.util, json, os, re, subprocess, sys

scope_path, root, changed_path, work, boot_paths, ci_test_paths_json, *rest = sys.argv[1:]
spec = importlib.util.spec_from_file_location("lane_scope", scope_path)
lane_scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lane_scope)
def take(items):
    count = int(items[0])
    return items[1 : 1 + count], items[1 + count :]
ci_tests, rest = take(rest)
pins, rest = take(rest)
runtime_pins, rest = take(rest)
boot_canaries, fallback = take(rest)
changed, deleted = [], set()
for line in open(changed_path, encoding="utf-8"):
    line = line.rstrip("\n")
    if line.startswith("#deleted: "):
        deleted.add(line[len("#deleted: "):])
    elif line and not line.startswith("#"):
        changed.append(line)
live = [p for p in changed if p not in deleted]
scopes = dict(line.rstrip("\n").split("\t", 1) for line in open(f"{work}/scopes.tsv", encoding="utf-8"))
hits = json.load(open(f"{work}/hits.json", encoding="utf-8"))

MODULE = re.compile(r"\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$")

# What oxlint itself skips (runtime/.oxlintrc.json, ignorePatterns, a JSON file with comments): a lint list of only
# such files makes oxlint say "No files found to lint" and fail, as an app's own scripts under runtime/assets/ did
# (A-1123-01, 25 Nov 2026), so they never go in the list. Each pattern is taken from runtime/ only (assets/ is
# runtime/assets/), never at any depth: src/agents/skills/ is linted, and must stay in the list.
_oxlintrc = open(os.path.join(root, "runtime", ".oxlintrc.json"), encoding="utf-8").read()
_ignore_block = re.search(r'"ignorePatterns"\s*:\s*\[(.*?)\]', _oxlintrc, re.S)
OXLINT_IGNORES = [p.rstrip("/") for p in re.findall(r'"([^"]+)"', _ignore_block.group(1))] if _ignore_block else []

def oxlint_ignores(rel):
    return any(rel == name or rel.startswith(name + "/") for name in OXLINT_IGNORES)
TEST = re.compile(r"\.test\.tsx?$")
ci_test_paths = json.loads(ci_test_paths_json)

def is_runnable(path):
    return TEST.search(path) and ".e2e.test." not in path

def from_rules(lane, prefix):
    detail = hits.get(lane) or {}
    found = set()
    for key in ("reference", "walker", "rooted", "snapshotTests"):
        found.update(p for p in detail.get(key, []) if is_runnable(p))
    return {p for p in found if p.startswith(prefix)}

full = {lane: scope for lane, scope in scopes.items() if scope.startswith("full:")}
out = subprocess.run(["git", "-C", root, "ls-files", "--", *fallback], capture_output=True, text=True, check=True)
named = {p for p in out.stdout.splitlines() if is_runnable(p)}
# The named tests stand in only for the package whose lane the rules cannot narrow.
runtime_whole = from_rules("runtime-unit", "runtime/")
if "runtime-unit" in full:
    runtime_whole |= {p for p in named if p.startswith("runtime/")}
platform_whole = from_rules("tests-unit", "platform-tests/")
runtime_changed = [p for p in live if p.startswith("runtime/")]
if runtime_changed:
    platform_whole |= set(pins)
    runtime_whole |= set(runtime_pins)
# The changed test files themselves.
runtime_whole |= {p for p in runtime_changed if is_runnable(p)}
platform_whole |= {p for p in live if p.startswith("platform-tests/") and is_runnable(p)}
# The listed CI_TESTS walk the repository, so the rules select them for every change.
# Run each listed CI test only when a changed path matches its declared path list,
# leaving other platform-tests/unit/ci-*.test.ts files (such as workflow pins) to the
# normal reference, walker and changed-file rules.
ci_selected = [
    test for test in ci_tests
    if any(lane_scope.matches_any(p, ci_test_paths.get(test, [])) for p in changed)
]
ci_managed = {f"platform-tests/{test}" for test in ci_tests}
platform_whole -= ci_managed
# The smoke tests need .env.test and a live runtime (PLAYER_ONE_URL), and the unit
# lane (`vitest run --dir unit`) never runs them; the rules' reference walk can
# still reach one, and a path they cannot narrow adds every test under the tree.
platform_whole = {p for p in platform_whole if not p.startswith("platform-tests/smoke/")}

# The boot canaries, for a change to what a gateway boot runs.
if any(re.search(boot_paths, p) for p in changed):
    runtime_whole |= set(boot_canaries)

lists = {
    "lint": [p[len("runtime/"):] for p in runtime_changed if MODULE.search(p) and not p.startswith("runtime/.generated/") and not oxlint_ignores(p[len("runtime/"):])],
    "runtime-whole": sorted(p[len("runtime/"):] for p in runtime_whole),
    "platform-whole": sorted(p[len("platform-tests/"):] for p in platform_whole),
    "ci-tests": ci_selected,
}
for name, items in lists.items():
    with open(f"{work}/{name}.list", "w", encoding="utf-8") as fh:
        fh.writelines(item + "\n" for item in items)
with open(f"{work}/flags", "w", encoding="utf-8") as fh:
    fh.write(f"BOUNDARIES={1 if any(p.startswith('runtime/') for p in changed) else 0}\n")
    # What the declaration build compiles (the plugin SDK and all it imports, tests
    # excluded), and what decides how it compiles: its config and its compiler.
    dts = any(
        (p.startswith("runtime/src/") and MODULE.search(p) and not TEST.search(p))
        or re.fullmatch(r"runtime/(tsconfig[^/]*\.json|package\.json|pnpm-lock\.yaml)", p)
        for p in changed
    )
    fh.write(f"DTS={1 if dts else 0}\n")
    fh.write(f"NOTHING={1 if all(s.startswith('skip:') for s in scopes.values()) and not ci_selected else 0}\n")
with open(f"{work}/full.txt", "w", encoding="utf-8") as fh:
    fh.writelines(f"{lane}: {scope[len('full:'):]}\n" for lane, scope in full.items())
EOF
[ $? -eq 0 ] || exit 2
# shellcheck disable=SC1091
. "$WORK/flags"

mapfile -t LINT < "$WORK/lint.list"
mapfile -t RUNTIME_WHOLE < "$WORK/runtime-whole.list"
mapfile -t PLATFORM_WHOLE < "$WORK/platform-whole.list"
mapfile -t CI_SELECTED < "$WORK/ci-tests.list"

# Chromium tests fail on the default runner image (no libglib-2.0.so.0); mirror the pool driver's rule
# (any *.chromium.test.ts in the plan needs the -browser runner image).
RUNNER_IMAGE=default
for _test in ${RUNTIME_WHOLE[@]+"${RUNTIME_WHOLE[@]}"} ${PLATFORM_WHOLE[@]+"${PLATFORM_WHOLE[@]}"}; do
  case "$_test" in
    *.chromium.test.ts | *.chromium.test.tsx)
      RUNNER_IMAGE=browser
      break
      ;;
  esac
done

echo "check-landing: $(grep -cv '^#' "$CHANGED") changed file(s)$([ "$LIST" = 1 ] || echo ", log in ${WORK#"$ROOT"/}")"
if [ "$NOTHING" = 1 ]; then
  echo "check-landing: nothing here reaches the runtime or the platform tests. Nothing to check."
  exit 0
fi
if [ -s "$WORK/full.txt" ]; then
  echo "check-landing: a battery would run these whole, which is not for this box; the named whole-tree tests are added to what the rules select for the other paths:"
  sed 's/^/  /' "$WORK/full.txt"
fi

if [ "$LIST" = 1 ]; then
  plan() {
    local title="$1"
    shift
    echo "$title"
    [ $# -eq 0 ] || printf '  %s\n' "$@"
  }
  [ "$BOUNDARIES" = 1 ] && echo "boundaries: pnpm --dir runtime check:boundaries"
  [ "$DTS" = 1 ] && echo "plugin-sdk-dts: pnpm --dir runtime build:plugin-sdk:dts (TypeScript 5.9)"
  plan "lint (${#LINT[@]}):" ${LINT[@]+"${LINT[@]}"}
  plan "runtime whole-tree tests (${#RUNTIME_WHOLE[@]}):" ${RUNTIME_WHOLE[@]+"${RUNTIME_WHOLE[@]}"}
  plan "platform whole-tree tests (${#PLATFORM_WHOLE[@]}):" ${PLATFORM_WHOLE[@]+"${PLATFORM_WHOLE[@]}"}
  [ "${#CI_SELECTED[@]}" -eq 0 ] || plan "CI tests:" "${CI_SELECTED[@]}"
  echo "step limits: ${STEP_LIMIT}, the whole-tree steps ${WHOLE_TREE_LIMIT}"
  echo "runner image: ${RUNNER_IMAGE}"
  exit 0
fi

FAILED=()
# step <name> <dir> <command...>: the output goes to a log, the verdict to the screen. LIMIT_FOR_STEP=<duration> before it
# replaces STEP_LIMIT for that step.
step() {
  local name="$1" dir="$2" limit="${LIMIT_FOR_STEP:-$STEP_LIMIT}" log started rc
  shift 2
  log="$WORK/$name.log"
  started=$SECONDS
  (cd "$ROOT/$dir" && timeout --kill-after=30s "$limit" "$@") > "$log" 2>&1
  rc=$?
  [ "$rc" -lt 124 ] || [ "$rc" -gt 137 ] || echo "check-landing: ${name} stopped at the ${limit} limit" >> "$log"
  if [ "$rc" = 0 ]; then
    printf 'PASS  %-18s %4ds\n' "$name" "$((SECONDS - started))"
    return 0
  fi
  printf 'FAIL  %-18s %4ds  %s\n' "$name" "$((SECONDS - started))" "${log#"$ROOT"/}"
  sed 's/\x1b\[[0-9;]*m//g' "$log" \
    | grep -aE '^ FAIL |^AssertionError|^Error: |^check:boundaries: FAILED|reproduce with|^[^ ]+:[0-9]+:[0-9]+: error|: error TS[0-9]+:|^MISSING from the page|^STALE on the page|^the page says|^PROBLEM |^regenerate it' \
    | sort -u | head -20 | sed 's/^/      /'
  # On a runner the log is inside the container and goes with it, so what the step printed last comes out here, in the
  # run's own log: for a step stopped at its limit, the files it had finished.
  echo "      --- the last ${FAIL_TAIL} lines of ${log#"$ROOT"/}:"
  # Node's warnings repeat once per fork (SQLite is experimental, and how to trace a warning) and fill a tail on their own.
  sed 's/\x1b\[[0-9;]*m//g' "$log" \
    | grep -avE '^[[:space:]]*$|ExperimentalWarning|^\(Use `node --trace-warnings' \
    | tail -n "$FAIL_TAIL" | sed 's/^/      | /'
  FAILED+=("$name")
}

[ "${#LINT[@]}" -eq 0 ] || step lint runtime npx oxlint --type-aware --type-check "${LINT[@]}"
[ "$BOUNDARIES" = 0 ] || step boundaries . pnpm --dir runtime -s check:boundaries
# The heap the runners' dist build gives it: the program is most of the runtime,
# and Node's default heap runs out (2026-11-17, at 2 GB on cmt).
dts_built_with_dist() {
  local rt_tree rt_status
  [ -n "${RUN_ON_DIST_TREE:-}" ] || return 1
  [ -f "$ROOT/runtime/dist/plugin-sdk/index.d.ts" ] || return 1
  rt_tree=$(git -C "$ROOT" rev-parse --verify "HEAD:runtime" 2>/dev/null) || return 1
  [ "$RUN_ON_DIST_TREE" = "$rt_tree" ] || return 1
  rt_status=$(git -C "$ROOT" status --porcelain -- runtime 2>/dev/null) || return 1
  [ -z "$rt_status" ]
}
if [ "$DTS" = 1 ]; then
  if dts_built_with_dist; then
    echo "PASS  plugin-sdk-dts  0s (built with the dist at runtime tree $RUN_ON_DIST_TREE)"
  else
    step plugin-sdk-dts runtime env NODE_OPTIONS=--max-old-space-size=6144 pnpm -s build:plugin-sdk:dts \
      --outDir "$WORK/plugin-sdk-dts" --tsBuildInfoFile "$WORK/plugin-sdk-dts/.tsbuildinfo"
    rm -rf "$WORK/plugin-sdk-dts"
  fi
fi
[ "${#RUNTIME_WHOLE[@]}" -eq 0 ] \
  || LIMIT_FOR_STEP=$WHOLE_TREE_LIMIT step runtime-whole-tree runtime pnpm vitest run --config vitest.config.ts --passWithNoTests "${RUNTIME_WHOLE[@]}"
[ "${#PLATFORM_WHOLE[@]}" -eq 0 ] \
  || LIMIT_FOR_STEP=$WHOLE_TREE_LIMIT step platform-whole-tree platform-tests npx vitest run --passWithNoTests "${PLATFORM_WHOLE[@]}"
[ "${#CI_SELECTED[@]}" -eq 0 ] || step ci-tests platform-tests npx vitest run "${CI_SELECTED[@]}"

if [ "${#FAILED[@]}" -gt 0 ]; then
  echo "check-landing: FAILED: ${FAILED[*]}. Do not land this yet."
  echo "  It reads the working tree: a failure in a file you did not touch may be another session's uncommitted work."
  exit 1
fi
echo "check-landing: every step passed. vitest related on what you changed is still your own step."
