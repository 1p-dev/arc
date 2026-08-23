#!/usr/bin/env bash
# test-all.test.sh -- regression tests for scripts/test-all.sh's lane verdicts.
#
# The defect these exist for: a lane that legitimately prints no test summary
# (a build, a boot probe) was judged by the rule for lanes that DO print one,
# where NO-SUMMARY is a failure. On 2026-08-23 `ui-dev-boot` booted the dev
# server, requested 1010 modules with 0 failing and exited 0, and the run
# reported it NO-SUMMARY and the whole gate NOT CLEAN. The classifier keyed on
# the lane NAME (`*-build`), so the first lane that was neither a test nor a
# build broke it.
#
# NO-SUMMARY must stay a failure for lanes that claim counts -- that rule is
# what caught the tests-unit teardown crash (#596) -- so the fix is a
# declaration, and this asserts the declaration is honoured.
#
#   bash scripts/test-all.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER="${1:-$HERE/test-all.sh}"
[ -f "$RUNNER" ] || { echo "no test-all.sh at $RUNNER" >&2; exit 1; }

pass=0; fail=0
ok()   { pass=$((pass+1)); printf '  ok   %s\n' "$1"; }
bad()  { fail=$((fail+1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }
check(){ if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "want [$3] got [$2]"; fi; }

echo "testing: $RUNNER"

# --- a declared no-counts lane that exits 0 is a PASS, not NO-SUMMARY --------
# ui-dev-boot is the real lane and the real defect. It costs ~40s and boots a
# dev server, which is the point: the bug only appears end to end, in how the
# run loop classifies what the lane printed.
out="$(bash "$RUNNER" --lanes=ui-dev-boot 2>&1)"; rc=$?

check "the boot lane exits 0"                "$rc" "0"
check "it is NOT reported as NO-SUMMARY"     "$(printf '%s' "$out" | grep -c 'ui-dev-boot.*NO-SUMMARY')" "0"
check "it is reported as ok (no test counts)" "$(printf '%s' "$out" | grep -c 'ui-dev-boot exit=0 ok (no test counts)')" "1"
check "the verdict is clean"                 "$(printf '%s' "$out" | grep -c 'RESULT: all lanes clean')" "1"

# A lane that DOES claim counts must still fail on NO-SUMMARY -- the property
# the declaration must not weaken.
check "NO-SUMMARY is still a failure for test lanes" \
  "$(grep -c '\[ "\$s" = "NO-SUMMARY" \] && failed=1' "$RUNNER")" "1"

echo
echo "passed $pass, failed $fail"
[ "$fail" -eq 0 ]
