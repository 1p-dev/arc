#!/usr/bin/env bash
#
# The files a changed-files battery is about: those that differ between the
# base the dispatch named (changed_since) and the sha under test.
#
#   scripts/ci/battery-changes.sh <since> <sha>
#
# Writes $BATTERY_CHANGES_DIR/changed.txt (default battery-changes/), one
# repo-relative path per line, for scripts/lane-scope.py and every lane job
# (TEST_ALL_CHANGED_FILES). With $GITHUB_OUTPUT set it also writes `since=`, the
# base resolved to its full sha, and `force_all=` when every lane must run.
#
# A TREE-TO-TREE DIFF, so the history between the two does not matter: a base
# that is not an ancestor (a rebased integration sha) still gives the exact
# set of files whose content differs. Both commits are fetched at depth 1 and
# without blobs, because --name-only --no-renames compares trees and never
# reads a file.
#
# A BASE THAT CANNOT BE READ REFUSES THE RUN, by name. Quietly running
# everything is the waste a changed-files run exists to stop, and quietly
# running nothing would be worse.
#
# THE ONE CHANGE NO DIFF HOLDS: the workflow file. The copy that runs comes
# from the default branch at $BATTERY_WORKFLOW_SHA, not from the tested sha, so
# the tested sha's own copy never runs and the diff's view of it says nothing.
# What matters is whether the machinery running now differs from the base's
# where it shapes a lane job: the top-level `env:` block and the `lane:` job,
# full-line comments and blank lines aside (lane_shape below). When those
# differ, the list gains `#force-all: <why>` and every lane runs whole; a
# change elsewhere in the file (the lanes, boot_matrix or summary job, an
# input, a comment) leaves every lane its scope (2026-10-31: the whole-file
# comparison reset every lane on almost every day's CI change). When either
# copy has no such block to extract, or a copy cannot be read, the whole files
# are compared, and they differ, so every lane runs whole. (The runner image is
# rebuilt outside any commit and is not caught here: that residual risk is
# stated in dev-skills/router-testing.)
set -euo pipefail

SINCE="${1:?usage: battery-changes.sh <since> <sha>}"
SHA="${2:?usage: battery-changes.sh <since> <sha>}"
OUT="${BATTERY_CHANGES_DIR:-battery-changes}"
WORKFLOW_SHA="${BATTERY_WORKFLOW_SHA:-}"
WORKFLOW_FILE=".github/workflows/battery.yml"
mkdir -p "$OUT"

# The part of a workflow file, on stdin, that shapes a lane job: the top-level
# `env:` block and the `lane:` job under `jobs:`, without blank lines or
# full-line comments, so a reworded comment is not a new machine. (A line in a
# run script that starts with `#` is dropped as well: a shell comment, unless a
# heredoc writes it out, which no lane step does.) Exits 1 when either block is
# missing.
lane_shape() {
  python3 -c '
import re, sys
lines = sys.stdin.read().split("\n")
def block(start, child_indent):
    for i, line in enumerate(lines):
        if re.fullmatch(start, line.rstrip()):
            out = [line.rstrip()]
            for nxt in lines[i + 1:]:
                if not nxt.strip() or nxt.lstrip().startswith("#"):
                    continue
                if len(nxt) - len(nxt.lstrip(" ")) < child_indent:
                    break
                out.append(nxt.rstrip())
            return out
    return None
env = block(r"env:", 1)
lane = block(r"  lane:", 3)
if env is None or lane is None:
    sys.exit(1)
print("\n".join(env + lane))
'
}

# Fetch a commit at depth 1, without blobs where the server allows it, unless
# this checkout already has it.
have_or_fetch() {
  local want="$1"
  git cat-file -e "${want}^{commit}" 2>/dev/null && return 0
  git fetch --no-tags --quiet --depth=1 --filter=blob:none origin "$want" 2>/dev/null \
    || git fetch --no-tags --quiet --depth=1 origin "$want" 2>/dev/null \
    || return 1
  git cat-file -e "FETCH_HEAD^{commit}" 2>/dev/null
}

if ! have_or_fetch "$SINCE"; then
  echo "::error title=changed_since cannot be read::'${SINCE}' is not a commit origin serves. A changed-files battery needs the base it is measured against: name the full sha of the last clean battery, or dispatch without changed_since."
  exit 1
fi
if git cat-file -e "${SINCE}^{commit}" 2>/dev/null; then
  base="$(git rev-parse --verify "${SINCE}^{commit}")"
else
  base="$(git rev-parse --verify "FETCH_HEAD^{commit}")"
fi

# NUL-separated and unquoted (-z, core.quotePath=false): git C-quotes a path
# holding a non-ASCII byte, a quote or a backslash, and a quoted path matches
# no lane's globs, so the lane that owns it would read as unchanged. A path
# with a newline cannot be one line of the list, so it runs every lane whole.
# A deleted file is also named on a `#deleted:` line: vitest drops a
# dependency that no longer exists, so no test's graph shows it, and
# scripts/lane-scope.py runs a lane whole for a deleted module in its reach.
git -c core.quotePath=false diff --name-status -z --no-renames "$base" "$SHA" > "$OUT/changed.z"
force=""
: > "$OUT/changed.txt"
deleted=""
while IFS= read -r -d '' status && IFS= read -r -d '' path; do
  case "$path" in
    *$'\n'*)
      force="a changed path holds a newline"
      continue
      ;;
  esac
  printf '%s\n' "$path" >> "$OUT/changed.txt"
  [ "$status" = "D" ] && deleted="${deleted}#deleted: ${path}"$'\n'
done < "$OUT/changed.z"
rm -f "$OUT/changed.z"
printf '%s' "$deleted" >> "$OUT/changed.txt"
count="$(grep -cv '^#' "$OUT/changed.txt" || true)"
echo "battery-changes: ${count:-0} file(s) differ between ${base} and ${SHA}"

if [ -z "$force" ] && [ -n "$WORKFLOW_SHA" ]; then
  if ! have_or_fetch "$WORKFLOW_SHA"; then
    force="the workflow file's commit ${WORKFLOW_SHA} could not be read"
  else
    # Blob ids from the trees first: equal files need no blob fetched.
    at_base="$(git rev-parse --verify --quiet "${base}:${WORKFLOW_FILE}" || echo none)"
    at_run="$(git rev-parse --verify --quiet "${WORKFLOW_SHA}:${WORKFLOW_FILE}" || echo none)"
    if [ "$at_base" != "$at_run" ]; then
      # The two blobs, fetched on demand from a blobless checkout. Either one
      # unreadable, or either without the blocks, compares the whole files.
      if [ "$at_base" != none ] && [ "$at_run" != none ] \
        && shape_base="$(git cat-file -p "$at_base" 2>/dev/null | lane_shape)" \
        && shape_run="$(git cat-file -p "$at_run" 2>/dev/null | lane_shape)"; then
        if [ "$shape_base" != "$shape_run" ]; then
          force="the lane job or top-level env of ${WORKFLOW_FILE} running this battery (${WORKFLOW_SHA}) differs from the one at ${base}"
        else
          echo "battery-changes: ${WORKFLOW_FILE} differs from the one at ${base} only outside the lane job and its env, so every lane keeps its scope"
        fi
      else
        force="${WORKFLOW_FILE} running this battery (${WORKFLOW_SHA}) differs from the one at ${base}"
      fi
    fi
  fi
fi
if [ -n "$force" ]; then
  printf '#force-all: %s\n' "$force" >> "$OUT/changed.txt"
  echo "battery-changes: every lane runs whole: ${force}"
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "since=${base}"
    echo "force_all=${force}"
  } >> "$GITHUB_OUTPUT"
fi
