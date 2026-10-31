#!/usr/bin/env bash
#
# One table for a whole CI battery, assembled from the per-lane rows.
#
#   scripts/ci/battery-summary.sh <rows-dir> <matrix-json> <boot-job-result> <sha>
#
# Each lane job writes <rows-dir>/<id>.tsv holding one line:
#
#   <lane>\t<verdict-exit>\t<the "=== lane exit=N ... ===" line>\t<the RESULT: line>\t<status>
#
# where <id> is the matrix entry's: the lane itself, or <lane>-<i>of<n> for one
# slice of a sharded lane. THE TABLE STAYS ONE ROW PER test-all.sh LANE, so the
# slices are folded back first: counts and flags summed, the worst status wins
# (harness over fail over pass), and a slice whose job wrote no row makes the
# lane NO RESULT for that slice by name -- the same rule as a lane with no row,
# because three green slices say nothing about the fourth.
#
# A slice the MATRIX never had is a different fact: the dispatch asked for
# only some slices (lanes=runtime-unit:2/4). Which ones ran is read from the
# matrix entries, and the row says "slice 2/4 only" and the verdict "clean for
# what ran; PARTIAL" -- not a failure, and never "every lane clean".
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
# A CHANGED-FILES BATTERY (env, so a ref without these reads none of them):
#   BATTERY_CHANGED_SINCE  the base sha; set only for such a run. `per-lane`
#                          when each lane ran against its own base, the newest
#                          sha it passed at (scripts/ci/battery-bases.py):
#                          every matrix entry and skipped lane then names its
#                          own in `since`, and a lane with none ran whole
#   BATTERY_SKIPPED_JSON   [{lane, reason}] the matrix left out: nothing they
#                          cover changed, so they took no runner
#   BATTERY_LANE_FILTER    the dispatch's lanes input, for the closing line
#   TEST_PROFILE           the dispatch's test_profile input, likewise
# Each row then gains a scope -- full (why), affected-only (N of M) or skipped
# (why, and the run it stands on) -- so a skipped lane is never read as a pass
# of everything, and the verdict says the run is evidence only together with
# the one at the base.
SINCE="${BATTERY_CHANGED_SINCE:-}"
SKIPPED_JSON="${BATTERY_SKIPPED_JSON:-}"
[ -n "$SKIPPED_JSON" ] || SKIPPED_JSON="[]"
LANE_FILTER_GIVEN="${BATTERY_LANE_FILTER:-}"
PROFILE_GIVEN="${TEST_PROFILE:-}"
SHORT_SINCE="${SINCE:0:12}"
# Each lane's own base, `<lane>\t<short sha or none>` lines, in a per-lane run.
LANE_BASES=""
EVIDENCE=""
if [ "$SINCE" = "per-lane" ]; then
  LANE_BASES="$(python3 -c '
import json, sys
seen = {}
for e in json.loads(sys.argv[1] or "[]") + json.loads(sys.argv[2] or "[]"):
    lane = e.get("lane")
    if lane and lane not in seen:
        seen[lane] = (e.get("since") or "none")[:12]
for lane, base in seen.items():
    print(lane + "\t" + base)
' "$MATRIX" "$SKIPPED_JSON")" || {
    echo "battery-summary: could not read each lane's base from the matrix." >&2
    exit 1
  }
fi
# The run a lane's skip or narrowing stands on: its own base in a per-lane run.
base_of() {
  if [ -n "$LANE_BASES" ]; then
    printf '%s\n' "$LANE_BASES" | awk -F'\t' -v l="$1" '$1 == l { print $2; exit }'
  else
    printf '%s' "$SHORT_SINCE"
  fi
}

baseline_for() {
  local v
  v=$(grep -E "^$1=" "$ROOT/scripts/typecheck-baseline.txt" 2>/dev/null | tail -1 | cut -d= -f2)
  echo "${v:-0}"
}

FOLDED="$(mktemp -d)"
trap 'rm -rf "$FOLDED"' EXIT
# Prints the lanes in matrix order and writes one <lane>.tsv per lane into
# $FOLDED: a whole lane's row copied as it is, a sharded lane's slices folded.
expected="$(python3 - "$MATRIX" "$ROWS" "$FOLDED" <<'PY'
import json, os, re, shutil, sys

matrix, rows, out = json.loads(sys.argv[1]), sys.argv[2], sys.argv[3]
order, slices = [], {}
for entry in matrix:
    lane = entry["lane"]
    n = int(entry.get("shards") or 1)
    i = int(entry.get("shard") or 1)
    if lane not in slices:
        order.append(lane)
        slices[lane] = []
    slices[lane].append((i, n, entry.get("id") or lane))

COUNTS = re.compile(r"files (\d+)/(\d+)f(?:/(\d+)s)? tests (\d+)/(\d+)f(?:/(\d+)s)?")
# `unaffected` (a changed-files slice that ran nothing) ranks below a pass:
# it never makes a lane worse, and a lane is unaffected only if every slice is.
RANK = {"unaffected": -1, "pass": 0, "fail": 1, "harness": 2}
SCOPE = re.compile(r" SCOPE:(\S+)")

def body(line):
    return re.sub(r" ===$", "", re.sub(r"^=== \S+ (exit=\d+ )?", "", line))

def fold_scope(pairs, n):
    """One lane's scope from its slices': full only if every slice ran whole,
    skipped if every slice found nothing, the affected counts summed (N of M,
    with how each was selected) when every slice ran a subset, all or nothing;
    and MIXED, slice by slice, when one slice ran whole for a reason of its
    own (a reach violation, a failed selection) beside slices that ran less.
    Calling that lane full would read as every test having run."""
    scopes = [s for _, s in pairs]
    known = [s for s in scopes if s]
    if not known:
        return None
    whole = [s for s in known if s.startswith("full:")]
    own = [s for s in whole if not s.startswith("full:all-affected")]
    if own and len(whole) == len(scopes):
        return own[0]
    if own:
        return "mixed:" + ";".join(f"{i}/{n}={s or 'unknown'}" for i, s in pairs)
    if len(known) == len(scopes) and all(s.startswith("skip:") for s in known):
        if all(s.startswith("skip:no-affected:") for s in known):
            total = sum(int(s.rsplit("/", 1)[1]) for s in known)
            return f"skip:no-affected:0/{total}"
        return known[0]
    n = m = g = r = o = 0
    for s in known:
        parts = s.split(":")
        if s.startswith("affected:") and len(parts) >= 2:
            a, b = (int(x) for x in parts[1].split("/"))
            n, m = n + a, m + b
            if len(parts) >= 3:
                x, y, z = (int(v) for v in parts[2].split("/"))
                g, r, o = g + x, r + y, o + z
        elif s.startswith("full:all-affected") or s.startswith("skip:no-affected"):
            a, b = (int(x) for x in parts[-1].split("/"))
            n, m = n + a, m + b
            if s.startswith("full:"):
                g += a
    if m and n == m:
        return f"full:all-affected:{n}/{m}"
    return f"affected:{n}/{m}:{g}/{r}/{o}"

for lane in order:
    parts = sorted(slices[lane])
    if len(parts) == 1 and parts[0][1] == 1:
        src = os.path.join(rows, parts[0][2] + ".tsv")
        if os.path.exists(src):
            shutil.copy(src, os.path.join(out, lane + ".tsv"))
        continue
    present, missing = [], []
    for i, n, rid in parts:
        src = os.path.join(rows, rid + ".tsv")
        if not os.path.exists(src):
            missing.append(f"{i}/{n}")
            continue
        f = (open(src, errors="replace").read().rstrip("\n").split("\t") + [""] * 5)[:5]
        present.append((i, n, f))
    if not present:
        continue  # no row at all: the lane is NO RESULT, exactly as unsharded
    n = parts[0][1]
    # A changed-files slice carries its scope on its line; it is folded on its
    # own and kept out of the counts.
    slice_scopes = []
    for i, _, f in present:
        m = SCOPE.search(f[2])
        slice_scopes.append((i, m.group(1) if m else None))
        f[2] = SCOPE.sub("", f[2])
    lane_scope = fold_scope(slice_scopes, n)
    rc = max(int(f[1]) if f[1].isdigit() else 1 for _, _, f in present)
    lane_exit = max(
        int(m.group(1)) if (m := re.search(r" exit=(\d+)", f[2])) else rc for _, _, f in present
    )
    worst = max(present, key=lambda p: RANK.get(p[2][4], 1))
    status, verdict = worst[2][4] or "fail", worst[2][3]
    # Slices that ran nothing have no counts to add.
    ran_slices = [p for p in present if p[2][4] != "unaffected"]
    summaries = [(i, body(f[2])) for i, _, f in ran_slices]
    counts = [COUNTS.search(s) for _, s in summaries]
    if not ran_slices:
        summary = "UNAFFECTED (no affected tests in any slice)"
    elif all(counts):
        tot = [sum(int(m.group(k) or 0) for m in counts) for k in range(1, 7)]
        flags = []
        for name in ("ZERO-TEST", "SUB-LANES", "TIMEOUTS"):
            total = sum(int(x) for _, s in summaries for x in re.findall(rf"{name}:(\d+)", s))
            if total:
                flags.append(f"{name}:{total}")
        if any("MAYBE-TRUNCATED" in s for _, s in summaries):
            flags.append("MAYBE-TRUNCATED")
        mism = [tuple(int(v) for v in m) for _, s in summaries for m in re.findall(r"SELECTION-MISMATCH:(\d+)/(\d+)", s)]
        if mism:
            flags.append(f"SELECTION-MISMATCH:{sum(c for c, _ in mism)}/{sum(t for _, t in mism)}")
        skipped = sorted({x for _, s in summaries for m in re.findall(r"MUST-RUN-SKIPPED:(\S+)", s) for x in m.split(",")})
        if skipped:
            flags.append("MUST-RUN-SKIPPED:" + ",".join(skipped))
        fs = f"/{tot[2]}s" if tot[2] else ""
        ts = f"/{tot[5]}s" if tot[5] else ""
        summary = " ".join([f"files {tot[0]}/{tot[1]}f{fs} tests {tot[3]}/{tot[4]}f{ts}"] + flags)
    else:
        # A slice that could not be counted makes the lane's total unknowable,
        # so there is no sum: the uncounted slices are shown as they reported and
        # the counted ones only named, since a partial count in the files column
        # would read as the lane's.
        uncounted = [f"shard {i}/{n}: {s}" for (i, s), m in zip(summaries, counts) if not m]
        counted = [f"{i}/{n}" for (i, _), m in zip(summaries, counts) if m]
        summary = "; ".join(uncounted)
        if counted:
            summary += f" (counted, see their logs: {','.join(counted)})"
    summary += f" SHARDS:{n}"
    # A battery asked for only some slices (lanes=runtime-unit:2/4). Which
    # slices the matrix HAS is the fact, read from the entries themselves, so
    # an entry stays exactly the full matrix's. Before this, one slice's row
    # read as the whole lane, and the battery said "every lane clean" over a
    # quarter of runtime-unit.
    ran = sorted({i for i, _, _ in parts})
    if ran != list(range(1, n + 1)):
        summary += f" PART:{','.join(str(i) for i in ran)}/{n}"
    if missing:
        summary += " MISSING-SHARDS:" + ",".join(missing)
        rc = max(rc, 1)
        status = status if RANK.get(status, 1) >= 1 else "fail"
    if lane_scope:
        summary += f" SCOPE:{lane_scope}"
    line = f"=== {lane} exit={lane_exit} {summary} ==="
    with open(os.path.join(out, lane + ".tsv"), "w") as fh:
        fh.write("\t".join([lane, str(rc), line, verdict, status]) + "\n")
print("\n".join(order))
PY
)" || {
  echo "battery-summary: could not read the matrix or fold its rows." >&2
  exit 1
}
# The lanes a changed-files run skipped before any job started, as
# "<lane>\t<reason>" lines.
skipped_rows="$(python3 -c '
import json, sys
for e in json.loads(sys.argv[1] or "[]"):
    print(str(e.get("lane", "?")) + "\t" + str(e.get("reason", "")))
' "$SKIPPED_JSON")" || {
  echo "battery-summary: could not read BATTERY_SKIPPED_JSON." >&2
  exit 1
}
if [ -z "$expected" ] && [ -z "$skipped_rows" ]; then
  # An empty matrix is a report only when a changed-files run skipped every
  # lane by name; otherwise it ran nothing and there is nothing to say.
  echo "battery-summary: the matrix names no lanes -- nothing to report on." >&2
  exit 1
fi
# The boot rehearsal writes its own row and is not in the matrix.
[ -f "$ROWS/boot-matrix.tsv" ] && cp "$ROWS/boot-matrix.tsv" "$FOLDED/boot-matrix.tsv"
# The boot rehearsal is not one of test-all.sh's lanes, so it is not in the
# matrix; it is expected only when its job actually ran.
if [ "$BOOT_RESULT" != "skipped" ]; then
  expected="${expected}
boot-matrix"
fi

# A scope token as the table says it.
scope_text() {
  local s="$1" n m g r o rest
  case "$s" in
    "") echo "full" ;;
    full:all-affected:*) echo "full (every test is affected: ${s##*:})" ;;
    full:*) echo "full (${s#full:})" ;;
    affected:*)
      rest="${s#affected:}"
      n="${rest%%/*}"
      rest="${rest#*/}"
      m="${rest%%:*}"
      rest="${rest#*:}"
      g="${rest%%/*}"
      rest="${rest#*/}"
      r="${rest%%/*}"
      o="${rest#*/}"
      echo "affected-only (${n} of ${m}; ${g} by import, ${r} by name, ${o} opaque)"
      ;;
    mixed:*)
      # Slice by slice: one slice ran whole for a reason of its own while the
      # others ran less, so the lane is neither full nor one N of M.
      local piece out=""
      rest="${s#mixed:}"
      while [ -n "$rest" ]; do
        piece="${rest%%;*}"
        [ "$piece" = "$rest" ] && rest="" || rest="${rest#*;}"
        out="${out:+$out; }slice ${piece%%=*} $(scope_text "${piece#*=}")"
      done
      echo "mixed by slice: ${out}"
      ;;
    skip:no-affected:*) echo "skipped (no affected tests: ${s##*:}; evidence \`${EVIDENCE:-$SHORT_SINCE}\`)" ;;
    skip:*) echo "skipped ($(printf '%s' "${s#skip:}" | tr '-' ' '); evidence \`${EVIDENCE:-$SHORT_SINCE}\`)" ;;
    *) echo "$s" ;;
  esac
}

echo "## Release battery -- \`${SHA}\`"
echo
if [ -n "$LANE_BASES" ]; then
  echo "Each lane against its own base, the newest sha it passed at in an earlier battery: it ran whole, ran only the tests the files changed since that base can affect, or was skipped, as its scope says. A lane with no earlier pass ran whole."
  echo
  echo "| lane | exit | files | tests | failures | note | scope |"
  echo "|---|---|---|---|---|---|---|"
elif [ -n "$SINCE" ]; then
  echo "Changed-files run: each lane ran whole, ran only the tests the files changed since \`${SHORT_SINCE}\` can affect, or was skipped, as its scope says."
  echo
  echo "| lane | exit | files | tests | failures | note | scope |"
  echo "|---|---|---|---|---|---|---|"
else
  echo "| lane | exit | files | tests | failures | note |"
  echo "|---|---|---|---|---|---|"
fi

failed=0
partial=""
harness_faults=""
must_run_skips=""
did_not_run=""
n_full=0
n_affected=0
n_skipped=0
# The scope cell, in a changed-files run only.
scope_cell() {
  [ -n "$SINCE" ] || return 0
  if [ -n "$LANE_BASES" ] && [ -n "$EVIDENCE" ]; then
    case "$EVIDENCE" in
      none) printf ' %s; no earlier pass |' "$1" ;;
      *) printf ' %s; base `%s` |' "$1" "$EVIDENCE" ;;
    esac
  else
    printf ' %s |' "$1"
  fi
  return 0
}
while read -r lane; do
  [ -n "$lane" ] || continue
  EVIDENCE="$(base_of "$lane")"
  [ "$lane" = "boot-matrix" ] && EVIDENCE=""
  row="$FOLDED/${lane}.tsv"
  if [ ! -f "$row" ]; then
    echo "| \`$lane\` | - | - | - | - | **NO RESULT** -- the job wrote no row (cancelled, timed out or crashed) |$(scope_cell -)"
    failed=1
    continue
  fi
  # Field 4 is the lane's own RESULT: line; the exit column already carries it.
  IFS=$'\t' read -r _ rc line _verdict status < "$row"
  summary="$(printf '%s' "$line" | sed -E 's/^=== [^ ]+ (exit=[0-9]+ )?//; s/ ===$//')"
  # The scope is its own token; it goes to its own column, not the note.
  lane_scope="$(printf '%s' "$summary" | sed -nE 's/.* ?SCOPE:([^ ]+).*/\1/p')"
  summary="$(printf '%s' "$summary" | sed -E 's/ ?SCOPE:[^ ]+//')"
  if [ "$lane" != "boot-matrix" ]; then
    case "$lane_scope" in
      skip:*) n_skipped=$(( n_skipped + 1 )) ;;
      # A mixed lane ran less than all of its tests, like an affected-only one.
      affected:* | mixed:*) n_affected=$(( n_affected + 1 )) ;;
      *) n_full=$(( n_full + 1 )) ;;
    esac
  fi
  # Only some slices were ASKED for. Not a failure and not NO RESULT -- the
  # battery did what it was told -- but the row must not read as the lane.
  # Worked out before anything else, because a requested slice that ran
  # nothing must say "slice 2/4 only" as much as one that ran.
  part_note=""
  case "$summary" in
    *PART:*)
      part="$(printf '%s' "$summary" | sed -nE 's/.*PART:([^ ]+).*/\1/p')"
      ran="${part%/*}"
      of="${part#*/}"
      not_run=""
      k=1
      while [ "$k" -le "$of" ]; do
        case ",$ran," in *",$k,"*) ;; *) not_run="${not_run}${not_run:+,}$k" ;; esac
        k=$(( k + 1 ))
      done
      word="slice"
      case "$ran" in *,*) word="slices" ;; esac
      others="slices ${not_run} were"
      case "$not_run" in *,*) ;; *) others="slice ${not_run} was" ;; esac
      part_note="**${word} ${ran}/${of} only**: ${others} not run by this battery. "
      partial="${partial:+$partial, }${lane} (${ran}/${of} only)"
      ;;
  esac
  if [ "${status:-}" = "unaffected" ]; then
    echo "| \`$lane\` | $rc | - | - | - | ${part_note}ran nothing: no test it runs can be reached by the change |$(scope_cell "$(scope_text "${lane_scope:-skip:no-affected}")")"
    [ "$rc" = "0" ] || failed=1
    continue
  fi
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
    note="$(printf '%s' "$summary" | grep -oE '(ZERO-TEST:[0-9]+|SUB-LANES:[0-9]+|MAYBE-TRUNCATED|TRUNCATED|TIMEOUTS:[0-9]+|MUST-RUN-SKIPPED:[^ ]+|MISSING-SHARDS:[^ ]+|SHARDS:[0-9]+|SELECTION-MISMATCH:[0-9]+/[0-9]+)' | tr '\n' ' ' || true)"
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
  note="${part_note}${note}"
  # Fewer files ran than the graph stage selected: a selected file never ran,
  # which test-all.sh counts as not clean. Said here, because the counts
  # beside it look like an ordinary pass.
  case "$summary" in
    *SELECTION-MISMATCH:*)
      mm="$(printf '%s' "$summary" | sed -nE 's/.*SELECTION-MISMATCH:([0-9]+)\/([0-9]+).*/\1 of the \2/p')"
      note="**SELECTION-MISMATCH** -- ${mm} selected test files ran; a selected file never ran. ${note}"
      ;;
  esac
  # A slice whose job wrote no row: the lane has NO RESULT for those files, so
  # the counts beside it are for the slices that did report, and say so.
  case "$note" in
    *MISSING-SHARDS:*)
      missing_names="$(printf '%s' "$note" | sed -nE 's/.*MISSING-SHARDS:([^ ]+).*/\1/p')"
      note="**NO RESULT** for shard(s) ${missing_names} -- their jobs wrote no row (cancelled, timed out or crashed), so any counts shown are the other slices'. ${note}"
      failed=1
      ;;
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
  # A job that skipped itself (the boot matrix when its base image cannot be
  # reached) rehearsed nothing: NO RESULT, whatever exit it wrote. Older rows
  # wrote exit 0 for a skip, which is how a skipped matrix read clean (#857).
  case "${status:-}" in
    skipped)
      note="**NO RESULT** -- this job SKIPPED itself and ran nothing: ${note}"
      did_not_run="${did_not_run:+$did_not_run }${lane}"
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
  echo "| \`$lane\` | $rc | $files | $tests | $fails | ${note:- } |$(scope_cell "$(scope_text "$lane_scope")")"
done <<EOF
$expected
EOF
# The lanes the path stage skipped before any job started: named, with why.
while IFS=$'\t' read -r lane reason; do
  [ -n "$lane" ] || continue
  EVIDENCE="$(base_of "$lane")"
  n_skipped=$(( n_skipped + 1 ))
  echo "| \`$lane\` | - | - | - | - | not run: nothing it covers changed |$(scope_cell "$(scope_text "skip:${reason}")")"
done <<EOF
$skipped_rows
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
elif [ -n "$did_not_run" ]; then
  echo "**RESULT: NO RESULT -- ${did_not_run} did not run.** A job that skips itself has"
  echo "not passed: this battery says nothing about what it covers. Its row names why."
  if [ -n "$harness_faults" ]; then
    echo
    echo "Also a HARNESS FAULT in: ${harness_faults}."
  fi
elif [ -n "$harness_faults" ]; then
  echo "**RESULT: HARNESS FAULT -- ${harness_faults}.** Those lanes produced no readable"
  echo "counts, so this battery says nothing about them either way. Read their uploaded"
  echo "logs; the rest of the table stands on its own."
elif [ "$failed" = "0" ] && [ -n "$LANE_BASES" ]; then
  echo "**RESULT: clean for what ran.** Each lane against its own base: ${n_full} full, ${n_affected} affected-only, ${n_skipped} skipped."
  echo "A skipped or affected-only lane is evidence only together with the run at the base its scope names."
  [ -n "$partial" ] && echo "PARTIAL lanes as well: ${partial}; cite the run that covered the other slices."
elif [ "$failed" = "0" ] && [ -n "$SINCE" ]; then
  echo "**RESULT: clean for what ran.** Changed-files run since \`${SHORT_SINCE}\`: ${n_full} full, ${n_affected} affected-only, ${n_skipped} skipped."
  echo "A skipped or affected-only lane is evidence only together with the run at \`${SHORT_SINCE}\`."
  [ -n "$partial" ] && echo "PARTIAL lanes as well: ${partial}; cite the run that covered the other slices."
elif [ "$failed" = "0" ] && [ -n "$partial" ]; then
  echo "**RESULT: clean for what ran; PARTIAL lanes: ${partial}.** The slices this battery"
  echo "was not asked for have no result here: cite the run that covered them."
elif [ "$failed" = "0" ]; then
  echo "**RESULT: every lane clean.**"
else
  echo "**RESULT: NOT CLEAN -- see the rows above with a non-zero exit or NO RESULT.**"
fi
if [ "$failed" != "0" ] && [ -n "$partial" ]; then
  echo
  echo "Also PARTIAL by request: ${partial}."
fi
# What the next changed-files battery may stand on, DECIDED here rather than
# left to a reader: "clean" above has two spellings ("every lane clean" and
# "clean for what ran") and a slice-only run says the second too. A run is a
# base when it is clean, ran every slice of every lane it covered, was not
# filtered (a filtered run covered only the lanes it ran) and ran with the
# default profile (another is not the local battery's command). A clean
# changed-files run qualifies: its skipped lanes stand on its own base, the
# chain the changed_since input describes. Whether it ran runtime-e2e or the
# boot rehearsal does not matter, because a changed-files run never skips
# those two: it runs them whole whenever they are asked for.
echo
not_base=""
[ "$failed" = "0" ] || not_base="${not_base:+$not_base; }RESULT is not clean"
[ -z "$partial" ] || not_base="${not_base:+$not_base; }it ran only some slices of ${partial}"
[ -z "$LANE_FILTER_GIVEN" ] || not_base="${not_base:+$not_base; }it was filtered (\`lanes=${LANE_FILTER_GIVEN}\`), so it covered only the lanes it ran"
[ -z "$PROFILE_GIVEN" ] || not_base="${not_base:+$not_base; }it ran with \`test_profile=${PROFILE_GIVEN}\`"
if [ -z "$not_base" ]; then
  echo "**This sha may be the next \`changed_since\`.**"
else
  echo "**This sha is not a base for the next \`changed_since\`:** ${not_base}."
fi
exit "$failed"
