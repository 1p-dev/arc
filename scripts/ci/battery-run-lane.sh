#!/usr/bin/env bash
#
# Run ONE battery lane and record its row.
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
# serialise against. Run this on the dev box and you MUST already hold the
# test-runner lock.
#
# THE EXIT CODE IS TEST-ALL.SH'S VERDICT, not the lane command's. A known-red
# typecheck exits non-zero every run by definition; only crossing its own
# baseline is a failure, and test-all.sh is what applies that rule.
#
# A LANE THAT PRINTED NO LINE OF ITS OWN IS NOT GREEN. If the run produced no
# `=== <lane> exit=... ===` line then nothing measurable happened, whatever the
# exit code says, and the row says NO-LANE-LINE and the lane fails. That is the
# same rule test-all.sh applies to a lane with no parseable summary, for the
# same reason: a summariser that greps for one line and finds nothing must not
# be able to answer "green".
#
# Environment:
#   TEST_ALL_OUT     where test-all.sh writes the lane log (default .battery-logs)
#   BATTERY_ROWS     where the row goes (default .battery-rows)
#   RUNNER_TEMP      scratch (default the system temp dir)
#   GITHUB_STEP_SUMMARY  appended to when set
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LANE="${1:-}"
if [ -z "$LANE" ]; then
  echo "usage: battery-run-lane.sh <lane>" >&2
  exit 2
fi

OUT_DIR="${TEST_ALL_OUT:-$ROOT/.battery-logs}"
ROWS_DIR="${BATTERY_ROWS:-$ROOT/.battery-rows}"
SCRATCH="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
mkdir -p "$OUT_DIR" "$ROWS_DIR"

transcript="$SCRATCH/battery-lane-$LANE.out"
rc=0
TEST_ALL_OUT="$OUT_DIR" bash "$ROOT/scripts/test-all.sh" --no-lock "--lanes=$LANE" \
  > "$transcript" 2>&1 || rc=$?
cat "$transcript"

# Tabs and quotes are stripped because the row is one tab-separated line.
line="$(grep -E "^=== ${LANE} exit=" "$transcript" | tail -1 | tr -d '\t"')"
verdict="$(grep -E "^RESULT:" "$transcript" | tail -1 | tr -d '\t"')"

if [ -z "$line" ]; then
  line="=== ${LANE} exit=${rc} NO-LANE-LINE ==="
  verdict="${verdict:-RESULT: the lane printed no summary line of its own}"
  [ "$rc" = "0" ] && rc=1
fi

printf '%s\t%s\t%s\t%s\n' "$LANE" "$rc" "$line" "$verdict" > "$ROWS_DIR/${LANE}.tsv"

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### ${LANE} (exit ${rc})"
    echo
    echo '```'
    echo "$line"
    echo "$verdict"
    echo '```'
  } >> "$GITHUB_STEP_SUMMARY"
fi

echo "$line"
exit "$rc"
