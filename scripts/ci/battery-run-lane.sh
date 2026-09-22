#!/usr/bin/env bash
#
# Run ONE battery lane, classify what came back, and record its row.
#
#   scripts/ci/battery-run-lane.sh <lane>
#
# The lane is run THROUGH scripts/test-all.sh, never as a copy of its command:
# the command, the env, the per-lane counts, ZERO-COLLECTION, NO-SUMMARY,
# MAYBE-TRUNCATED and the typecheck baselines are all that script's, and this
# one only carries the answer out.
#
# --no-lock: scripts/lock.sh serialises agents sharing ONE dev box. A CI runner
# is a single-use container running exactly one lane, so there is nothing to
# serialise against. Run this on the dev box and you MUST already hold the lock.
#
# THREE OUTCOMES, NOT TWO. The first CI battery (run 33751029440, v0.3.183)
# reported every vitest lane as a failure when several of them had in fact
# passed: test-all.sh could not parse their counts, called it NO-SUMMARY, and
# exited 1 -- correctly, because a summariser that finds nothing must never say
# green. But "the tests failed" and "the harness could not read the tests" are
# different facts and a table that renders them identically sends people to read
# the wrong log. So:
#
#   pass     the lane ran and test-all.sh's verdict is clean        exit 0
#   fail     the lane ran and its verdict is not clean              exit 1
#   harness  no parseable summary, or no lane line at all           exit 2
#
# The verdict itself is never re-derived here: `pass` and `fail` are
# test-all.sh's own exit code, which is what keeps a known-red typecheck (tc-*
# exits non-zero every run against its baseline) reading correctly. `harness`
# only reclassifies one of that script's own failure reasons; it never turns a
# failure into a pass.
#
# THE EVIDENCE IS IN THE LANE LOG, NOT THE JOB LOG. test-all.sh writes each
# lane's real output to $TEST_ALL_OUT/<lane>.log and prints only the one-line
# summary to stdout, so a job log alone cannot say why a lane failed. That file
# is uploaded as an artifact; a bounded tail of it is ALSO echoed here whenever
# the lane did not pass, so the evidence survives an upload that does not
# happen.
#
# Environment:
#   TEST_ALL_OUT     where test-all.sh writes the lane log (default .local/tmp/battery-logs)
#   BATTERY_ROWS     where the row goes (default .local/tmp/battery-rows)
#   RUNNER_TEMP      scratch (default the system temp dir)
#   GITHUB_OUTPUT    when set, gains lane_status, lane_exit and rc
#   GITHUB_STEP_SUMMARY  appended to when set
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LANE="${1:-}"
if [ -z "$LANE" ]; then
  echo "usage: battery-run-lane.sh <lane>" >&2
  exit 2
fi

OUT_DIR="${TEST_ALL_OUT:-$ROOT/.local/tmp/battery-logs}"
ROWS_DIR="${BATTERY_ROWS:-$ROOT/.local/tmp/battery-rows}"
SCRATCH="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
mkdir -p "$OUT_DIR" "$ROWS_DIR"

transcript="$SCRATCH/battery-lane-$LANE.out"
rc=0
# runtime-e2e exists only under --with-e2e; any other lane is unaffected by it.
extra=()
[ "$LANE" = "runtime-e2e" ] && extra+=(--with-e2e)
TEST_ALL_OUT="$OUT_DIR" bash "$ROOT/scripts/test-all.sh" --no-lock "--lanes=$LANE" "${extra[@]}" \
  > "$transcript" 2>&1 || rc=$?
cat "$transcript"

# Tabs and quotes are stripped because the row is one tab-separated line.
line="$(grep -E "^=== ${LANE} exit=" "$transcript" | tail -1 | tr -d '\t"')"
verdict="$(grep -E "^RESULT:" "$transcript" | tail -1 | tr -d '\t"')"

if [ -z "$line" ]; then
  lane_exit="$rc"
  summary="NO-LANE-LINE"
  line="=== ${LANE} exit=${lane_exit} NO-LANE-LINE ==="
  verdict="${verdict:-RESULT: the lane printed no summary line of its own}"
else
  lane_exit="$(printf '%s' "$line" | sed -nE 's/^=== [^ ]+ exit=([0-9]+).*/\1/p')"
  summary="$(printf '%s' "$line" | sed -E 's/^=== [^ ]+ (exit=[0-9]+ )?//; s/ ===$//')"
fi
lane_exit="${lane_exit:-$rc}"

case "$summary" in
  NO-SUMMARY | NO-LANE-LINE)
    status=harness
    exit_code=2
    ;;
  *)
    if [ "$rc" = "0" ]; then
      status=pass
      exit_code=0
    else
      status=fail
      exit_code=1
    fi
    ;;
esac

printf '%s\t%s\t%s\t%s\t%s\n' "$LANE" "$exit_code" "$line" "$verdict" "$status" \
  > "$ROWS_DIR/${LANE}.tsv"

lane_log="$OUT_DIR/${LANE}.log"

# THE SUMMARY-LINE PROBE. test-all.sh parses each lane's counts out of the
# vitest summary with `^ +Test Files`, and on the first CI battery that matched
# nothing for every vitest lane. Whether the cause is a missing leading space,
# an ANSI escape, or no such line at all is one reading of one line, so the
# harness takes that reading every run instead of leaving it to be guessed.
echo "--- summary-line probe: $lane_log"
if [ ! -f "$lane_log" ]; then
  echo "    NO LANE LOG. test-all.sh did not write one, so the lane never started."
else
  echo "    bytes: $(wc -c < "$lane_log")"
  hit="$(grep -n -m1 -a 'Test Files' "$lane_log")"
  if [ -z "$hit" ]; then
    echo "    no line containing 'Test Files' at all -- so the question is what IS in there:"
    echo "    ---- first 40 lines, escapes shown ----"
    head -40 "$lane_log" | cat -v | sed 's/^/    /'
    echo "    ---- last 40 lines, escapes shown ----"
    tail -40 "$lane_log" | cat -v | sed 's/^/    /'
    echo "    ---- end ----"
  else
    echo "    first match, escapes shown as ^[ and the line bracketed:"
    raw="$(grep -m1 -a 'Test Files' "$lane_log")"
    printf '    [%s]\n' "$(printf '%s' "$raw" | cat -v)"
    printf '    first character: [%s]\n' "$(printf '%s' "$raw" | head -c 1 | cat -v)"
    printf '    column of "Test Files": %s (1 = column 0, 2 = one leading space)\n' \
      "$(printf '%s' "$raw" | awk '{ print index($0, "Test Files") }')"
  fi
fi

# The tail, whenever the lane did not pass, so a failed upload cannot leave the
# run with no evidence at all.
if [ "$status" != "pass" ] && [ -f "$lane_log" ]; then
  echo "--- last 120 lines of $lane_log"
  tail -120 "$lane_log"
  echo "--- end of $lane_log (full file is the uploaded artifact)"
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "lane_status=$status"
    echo "lane_exit=$lane_exit"
    echo "rc=$exit_code"
  } >> "$GITHUB_OUTPUT"
fi

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### ${LANE} -- ${status} (lane exit ${lane_exit})"
    echo
    echo '```'
    echo "$line"
    echo "$verdict"
    echo '```'
  } >> "$GITHUB_STEP_SUMMARY"
fi

echo "$line"
echo "battery-run-lane: ${LANE} status=${status} lane_exit=${lane_exit} test-all_exit=${rc}"
exit "$exit_code"
