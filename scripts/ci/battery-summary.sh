#!/usr/bin/env bash
#
# One table for a whole CI battery, assembled from the per-lane rows.
#
#   scripts/ci/battery-summary.sh <rows-dir> <matrix-json> <boot-job-result> <sha>
#
# Each lane job writes <rows-dir>/<lane>.tsv holding one line:
#
#   <lane>\t<verdict-exit>\t<the "=== lane exit=N ... ===" line>\t<the RESULT: line>
#
# Prints a markdown table on stdout and exits non-zero if the battery is not
# clean. Two rules carried over from scripts/test-all.sh, because a summariser
# is precisely the thing that reports green by finding nothing:
#
#  * A lane the matrix declared but whose job wrote NO row is NAMED as
#    NO RESULT and fails the battery. An absent row and a passing row must
#    never read the same.
#  * The `exit` column is test-all.sh's VERDICT for that lane, not the raw exit
#    of the command. A known-red typecheck exits non-zero by definition, so its
#    exit code cannot be the verdict -- only crossing its own baseline is. That
#    baseline is read here the same way test-all.sh's `baseline_for` reads it
#    (same file, same grep) and printed beside the row, so a known-environmental
#    row is NAMED in the table rather than hidden from it.
set -uo pipefail

ROWS="${1:?usage: battery-summary.sh <rows-dir> <matrix-json> <boot-result> <sha>}"
MATRIX="${2:?}"
BOOT_RESULT="${3:-skipped}"
SHA="${4:-unknown}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

baseline_for() {
  local v
  v=$(grep -E "^$1=" "$ROOT/scripts/typecheck-baseline.txt" 2>/dev/null | tail -1 | cut -d= -f2)
  echo "${v:-0}"
}

expected="$(printf '%s' "$MATRIX" | grep -o '"lane":"[^"]*"' | cut -d'"' -f4)"
if [ -z "$expected" ]; then
  echo "battery-summary: the matrix names no lanes -- nothing to report on." >&2
  exit 1
fi
# The boot rehearsal is not one of test-all.sh's lanes, so it is not in the
# matrix; it is expected only when its job actually ran.
if [ "$BOOT_RESULT" != "skipped" ]; then
  expected="${expected}
boot-matrix"
fi

echo "## Release battery -- \`${SHA}\`"
echo
echo "| lane | exit | files | tests | failures | note |"
echo "|---|---|---|---|---|---|"

failed=0
harness_faults=""
must_run_skips=""
while read -r lane; do
  [ -n "$lane" ] || continue
  row="$ROWS/${lane}.tsv"
  if [ ! -f "$row" ]; then
    echo "| \`$lane\` | - | - | - | - | **NO RESULT** -- the job wrote no row (cancelled, timed out or crashed) |"
    failed=1
    continue
  fi
  # Field 4 is the lane's own RESULT: line; the exit column already carries it.
  IFS=$'\t' read -r _ rc line _verdict status < "$row"
  summary="$(printf '%s' "$line" | sed -E 's/^=== [^ ]+ (exit=[0-9]+ )?//; s/ ===$//')"
  files="-"
  tests="-"
  fails="-"
  note=""
  if printf '%s' "$summary" | grep -qE 'files [0-9]+'; then
    files="$(printf '%s' "$summary" | sed -nE 's/.*files ([0-9]+\/[0-9]+f[^ ]*).*/\1/p')"
    tests="$(printf '%s' "$summary" | sed -nE 's/.*tests ([0-9]+\/[0-9]+f[^ ]*).*/\1/p')"
    ff="$(printf '%s' "$files" | sed -nE 's#.*/([0-9]+)f.*#\1#p')"
    tf="$(printf '%s' "$tests" | sed -nE 's#.*/([0-9]+)f.*#\1#p')"
    fails="files ${ff:-0}, tests ${tf:-0}"
    # ZERO-TEST, SUB-LANES and MAYBE-TRUNCATED are test-all.sh's own honesty
    # flags. A truncated lane measured less than it looks like it measured, so
    # the flag travels into the table rather than being dropped as noise.
    note="$(printf '%s' "$summary" | grep -oE '(ZERO-TEST:[0-9]+|SUB-LANES:[0-9]+|MAYBE-TRUNCATED|TRUNCATED|TIMEOUTS:[0-9]+|MUST-RUN-SKIPPED:[^ ]+)' | tr '\n' ' ' || true)"
    # TIMEOUT vs a failing suite (#692). A test the runner killed on the clock
    # and a test that asserted and failed send the reader to different places,
    # and the second is the one that gets lost: the auto-reply lane of run
    # 33784096559 had four failing tests, three of them timeouts and one a real
    # assertion. So the row says which, and how many of each.
    to="$(printf '%s' "$summary" | sed -nE 's/.*TIMEOUTS:([0-9]+).*/\1/p')"
    if [ -n "$to" ] && [ "${tf:-0}" -gt 0 ]; then
      if [ "$to" -ge "${tf:-0}" ]; then
        note="**TIMEOUT** -- every failing test in this lane ran out of clock, none asserted. ${note}"
      else
        note="**TIMEOUT x${to} + $(( tf - to )) real** -- ${to} of ${tf} failing tests ran out of clock; the rest asserted. ${note}"
      fi
    fi
  else
    note="$summary"
  fi
  case "$lane" in
    tc-*) note="${note} (baseline $(baseline_for "$lane"))" ;;
  esac
  # A must-run file that skipped is NO RESULT, never green and never a red
  # suite: the file did not run. Rendered before the harness case because a
  # lane can be both, and "we could not read the counts" is the larger fact.
  case "$note" in
    *MUST-RUN-SKIPPED:*)
      skipped_names="$(printf '%s' "$note" | sed -nE 's/.*MUST-RUN-SKIPPED:([^ ]+).*/\1/p')"
      note="**NO RESULT** -- a must-run test file was SKIPPED (${skipped_names}), so this lane says nothing about it. See scripts/ci/must-run-tests.txt. ${note}"
      must_run_skips="${must_run_skips:+$must_run_skips }${lane}"
      failed=1
      ;;
  esac
  case "${status:-}" in
    harness)
      note="**HARNESS FAULT** -- ${note}: test-all.sh could not read this lane's counts, so the run says nothing about whether its tests passed"
      harness_faults="${harness_faults:+$harness_faults }$lane"
      ;;
  esac
  [ "$rc" = "0" ] || failed=1
  echo "| \`$lane\` | $rc | $files | $tests | $fails | ${note:- } |"
done <<EOF
$expected
EOF

echo
echo "Counts are \`scripts/test-all.sh\`'s own, in its \`files N/Ff tests N/Ff\` shape."
echo "\`exit\` is that script's VERDICT for the lane: a \`tc-*\` package that is known-red"
echo "exits non-zero every run, and only crossing the baseline named beside it is a failure."
echo
if [ -n "$must_run_skips" ]; then
  echo "**RESULT: NO RESULT -- ${must_run_skips}.** A file on the must-run list"
  echo "(\`scripts/ci/must-run-tests.txt\`) was SKIPPED, so those lanes are neither green"
  echo "nor red for it: it never ran. \`scripts/ci/install-runtime-principal.sh\` is what"
  echo "gives a runner the identity boundary those suites need."
  if [ -n "$harness_faults" ]; then
    echo
    echo "Also a HARNESS FAULT in: ${harness_faults}."
  fi
elif [ -n "$harness_faults" ]; then
  echo "**RESULT: HARNESS FAULT -- ${harness_faults}.** Those lanes produced no readable"
  echo "counts, so this battery says nothing about them either way. Read their uploaded"
  echo "logs; the rest of the table stands on its own."
elif [ "$failed" = "0" ]; then
  echo "**RESULT: every lane clean.**"
else
  echo "**RESULT: NOT CLEAN -- see the rows above with a non-zero exit or NO RESULT.**"
fi
exit "$failed"
