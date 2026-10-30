#!/usr/bin/env bash
#
# Run ONE battery lane, classify what came back, and record its row.
#
#   scripts/ci/battery-run-lane.sh <lane> [<i>/<n>]
#
# With a slice, the lane runs as `test-all.sh --shard=<i>/<n>` and its row is
# written as <lane>-<i>of<n>.tsv -- the `id` scripts/ci/battery-matrix.sh gives
# that job -- for battery-summary.sh to fold back into one row per lane. The row
# itself still names the LANE. 1/1, or no second argument, is the whole lane.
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
# and a fourth in a changed-files battery (BATTERY_CHANGED_SINCE):
#
#   unaffected  nothing this lane runs can be reached by the change,  exit 0
#               so it ran nothing (test-all.sh's UNAFFECTED); its
#               evidence is the battery at the base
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
#   BATTERY_MEM_PROBE    1 to measure the lane's memory (battery-plan.sh's mem_probe)
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LANE="${1:-}"
SHARD="${2:-1/1}"
if [ -z "$LANE" ]; then
  echo "usage: battery-run-lane.sh <lane> [<i>/<n>]" >&2
  exit 2
fi
ROW_ID="$LANE"
shard_args=()
if [ "$SHARD" != "1/1" ]; then
  ROW_ID="${LANE}-${SHARD%/*}of${SHARD#*/}"
  shard_args=("--shard=$SHARD")
fi

OUT_DIR="${TEST_ALL_OUT:-$ROOT/.local/tmp/battery-logs}"
ROWS_DIR="${BATTERY_ROWS:-$ROOT/.local/tmp/battery-rows}"
SCRATCH="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
mkdir -p "$OUT_DIR" "$ROWS_DIR"

transcript="$SCRATCH/battery-lane-$LANE.out"
rc=0
# The e2e lanes exist only under --with-e2e; any other lane is unaffected by it.
extra=()
case "$LANE" in runtime-e2e | runtime-e2e-mesh) extra+=(--with-e2e) ;; esac
# A changed-files battery: test-all.sh decides whether this lane runs whole,
# runs only its affected tests, or runs nothing (UNAFFECTED), from the list in
# TEST_ALL_CHANGED_FILES that the lanes job computed.
[ -n "${BATTERY_CHANGED_SINCE:-}" ] && extra+=("--changed-since=${BATTERY_CHANGED_SINCE}")

# THE MEMORY PROBE (BATTERY_MEM_PROBE=1, tc-runtime today). That lane was killed
# on hosted runners with exit 143 and an empty log, so nothing said how much it
# had used. Two readings, because one of them has to survive the kill:
#
#   * a sample every 30 s of MemAvailable and the largest process, printed to
#     the job log as it happens (the job log streams, so a killed job keeps
#     every line written before the kill) and to <lane>.memory.log beside the
#     lane log, which the upload carries;
#   * /usr/bin/time -v around the lane, whose "Maximum resident set size" is the
#     peak of the LARGEST single process (the kernel does not sum a tree), which
#     for tc-runtime is the Go compiler. Printed and appended to the lane log
#     when the lane ends -- so only when it ends.
runner=()
sampler=""
time_file=""
mem_log="$OUT_DIR/${LANE}.memory.log"
sample_memory() {
  local avail top
  avail="$(awk '$1 == "MemAvailable:" { print int($2 / 1024) }' /proc/meminfo 2>/dev/null)"
  top="$(ps -eo rss=,comm= --sort=-rss 2>/dev/null | awk 'NR == 1 { printf "%s %d MB", $2, $1 / 1024 }')"
  printf 'memory %s: MemAvailable %s MB, largest process %s\n' \
    "$(date -u +%H:%M:%S)" "${avail:-?}" "${top:-?}" | tee -a "$mem_log"
}
if [ "${BATTERY_MEM_PROBE:-}" = "1" ]; then
  : > "$mem_log"
  # The first sample is taken before the lane starts, so even a lane killed in
  # its first seconds leaves the baseline it started from.
  sample_memory
  # The sleep's output goes nowhere, so a sleep outliving the killed loop cannot
  # hold the step's stdout open.
  ( while sleep 30 </dev/null >/dev/null 2>&1; do sample_memory; done ) &
  sampler=$!
  if [ -x /usr/bin/time ]; then
    time_file="$SCRATCH/battery-lane-$LANE.time"
    runner=(/usr/bin/time -v -o "$time_file")
  else
    echo "memory: no /usr/bin/time on this runner, so the 30 s samples are the only reading" | tee -a "$mem_log"
  fi
fi

# Stream the lane's own log into the job output while it runs, so the Actions
# page shows the tests as they finish rather than nothing until the lane ends.
# The whole log is still uploaded as the lane's artifact. tail -F waits for
# test-all.sh to create the file. BATTERY_STREAM=0 turns the stream off.
follower=""
if [ "${BATTERY_STREAM:-1}" = "1" ]; then
  tail -n +1 -F "$OUT_DIR/${LANE}.log" 2>/dev/null </dev/null &
  follower=$!
fi

TEST_ALL_OUT="$OUT_DIR" ${runner[@]+"${runner[@]}"} bash "$ROOT/scripts/test-all.sh" --no-lock "--lanes=$LANE" \
  ${extra[@]+"${extra[@]}"} ${shard_args[@]+"${shard_args[@]}"} \
  > "$transcript" 2>&1 || rc=$?
if [ -n "$follower" ]; then
  # A moment for the last lines to be read, then stop following.
  sleep 1
  { kill "$follower" && wait "$follower"; } 2>/dev/null
fi
if [ -n "$sampler" ]; then
  { kill "$sampler" && wait "$sampler"; } 2>/dev/null
  sample_memory
fi
cat "$transcript"

if [ -n "$time_file" ] && [ -f "$time_file" ]; then
  peak_kb="$(sed -nE 's/^[[:space:]]*Maximum resident set size \(kbytes\): ([0-9]+).*/\1/p' "$time_file")"
  peak="memory: peak resident set of the largest process in ${LANE}: $(( ${peak_kb:-0} / 1024 )) MB (/usr/bin/time -v)"
  echo "$peak" | tee -a "$mem_log"
  if [ -f "$OUT_DIR/${LANE}.log" ]; then
    {
      echo
      echo "$peak"
      cat "$time_file"
    } >> "$OUT_DIR/${LANE}.log"
  fi
fi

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
  # Nothing this lane runs could be affected by the change. Not a failure, and
  # not a pass either: the summary shows it as skipped, with the run it stands
  # on, and the job does not fail.
  UNAFFECTED*)
    status=unaffected
    exit_code=0
    [ "$rc" = "0" ] || { status=fail; exit_code=1; }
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

# The lane's scope in a changed-files run (full, affected-only, or skipped,
# with its reason) is its own line in the transcript, so the classification
# above never sees it: NO-SUMMARY is matched for equality. It joins the row's
# lane line only now, for the summary's scope column.
scope="$(grep -E "^=== ${LANE} SCOPE:" "$transcript" | tail -1 | sed -E 's/^=== [^ ]+ (SCOPE:[^ ]+) ===$/\1/' | tr -d '\t"')"
[ -n "$scope" ] && line="${line% ===} ${scope} ==="

printf '%s\t%s\t%s\t%s\t%s\n' "$LANE" "$exit_code" "$line" "$verdict" "$status" \
  > "$ROWS_DIR/${ROW_ID}.tsv"

lane_log="$OUT_DIR/${LANE}.log"
# Every changed-files job leaves both files, whatever happened: the upload
# refuses an empty directory, and a reader looks for the selection where the
# evidence would be.
if [ -n "${BATTERY_CHANGED_SINCE:-}" ]; then
  [ -f "$lane_log" ] || printf '%s\n%s\n' "$line" "$verdict" > "$lane_log"
  [ -f "$OUT_DIR/${LANE}.selection.json" ] \
    || printf '{"lane":"%s","scope":"%s","since":"%s"}\n' "$LANE" "${scope#SCOPE:}" "$BATTERY_CHANGED_SINCE" \
      > "$OUT_DIR/${LANE}.selection.json"
fi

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
  heading="${status} (lane exit ${lane_exit})"
  [ "$status" = "unaffected" ] && heading="skipped (no affected tests)"
  {
    echo "### ${ROW_ID} -- ${heading}"
    echo
    echo '```'
    echo "$line"
    echo "$verdict"
    echo '```'
  } >> "$GITHUB_STEP_SUMMARY"
fi

echo "$line"
echo "battery-run-lane: ${ROW_ID} status=${status} lane_exit=${lane_exit} test-all_exit=${rc}"
exit "$exit_code"
