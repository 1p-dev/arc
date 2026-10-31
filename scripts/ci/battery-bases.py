#!/usr/bin/env python3
"""Each lane's own base: the newest sha at which that lane last passed.

    battery-bases.py bases <lane>...
        Prints {lane: {"base", "run", "why"}} as JSON: for each lane, the
        tested sha of the newest battery run in which the WHOLE lane passed,
        or a null base and why none counts.

    battery-bases.py plan <sha> [<lane-filter>]
        The matrix of a battery that runs every lane against its own base.
        Prints the matrix JSON on stdout, as scripts/ci/battery-matrix.sh does,
        and writes skipped.json and bases.json to $BATTERY_MATRIX_SIDE. Lanes
        that share a base go through the changed-files machinery together: the
        changed list from scripts/ci/battery-changes.sh into
        $BATTERY_CHANGES_ROOT/<base>/changed.txt (default battery-changes/),
        then scripts/ci/battery-matrix.sh with that base and that list. Every
        entry and every skipped lane carries `since`, its base, so its job and
        the summary read their own. A lane with no base runs whole.

Operator, 2026-10-31: "not re-run tests that just passed ... we should be
doing that". A changed-files battery used to take ONE base, and only a battery
whose whole RESULT was clean could be one, so a single red lane anywhere sent
every lane back to the last fully clean battery. A lane's own last pass is
evidence about that lane whatever the other lanes did.

WHERE THE HISTORY COMES FROM. GitHub's record of the battery runs, so every
past run counts, including the ones before this script existed: the runs of
.github/workflows/battery.yml, newest first, each run's jobs as their latest
attempt (so a slice that failed and passed on "Re-run failed jobs" counts,
which tests the same sha), and each run's tested sha. That sha is the name of
the lanes job's `battery sha <sha>` step from 2026-10-31 on, and before that
the `battery sha: <sha>` line its resolve step logs. $BATTERY_BASES_HISTORY
names a JSON file of the same shape instead, for the tests and for a dry run:

    [{"id": 1, "sha": "<40 hex>", "jobs": [{"name": "runtime-unit 1/4",
      "status": "completed", "conclusion": "success"}, ...]}, ...]

WHAT COUNTS AS A PASS. Only a completed job whose conclusion is success: a
skipped, cancelled or failed one never does. A sliced lane passed at a sha
only when every one of its slices passed in that run; one slice dispatched on
its own is no evidence about the others, which ran elsewhere or not at all. A
lane that passed in a changed-files run passed at that run's sha for
everything it covers, so that sha is its base: what it skipped had already
passed at its own base, and nothing it covers changed in between.

EVERY UNCERTAINTY RESOLVES TO RUNNING. A history that cannot be read, a run
whose sha cannot be recovered, or a base the changed list cannot be computed
against makes the lanes involved run whole; nothing is ever skipped because
something failed. The rest is the changed-files machinery's own rules: a
change to the workflow file or to the battery's scripts runs every lane whole
(scripts/lane-scope.py GLOBAL_TRIGGERS, scripts/ci/battery-changes.sh), and
runtime-e2e runs whole whenever it is asked for.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
WORKFLOW_FILE = "battery.yml"
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
STEP_SHA = re.compile(r"^battery sha ([0-9a-f]{40})$")
LOG_SHA = re.compile(r"battery sha: ([0-9a-f]{40})\b")


def log(message):
    print(f"battery-bases: {message}", file=sys.stderr)


# ── The history ─────────────────────────────────────────────────────────────


def api(path):
    """A GET on GitHub's REST API. The token goes on the first request only
    (an unredirected header), so a log download that redirects to blob
    storage does not carry it there."""
    base = os.environ.get("GITHUB_API_URL", "https://api.github.com")
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""  # secret-scan-ok: read from the environment, never written down
    request = urllib.request.Request(path if path.startswith("https://") else base + path)
    if token:
        request.add_unredirected_header("Authorization", f"Bearer {token}")
    request.add_header("Accept", "application/vnd.github+json")
    request.add_header("X-GitHub-Api-Version", "2022-11-28")
    # GitHub answers a 502 now and then; three tries before giving up.
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.read()
        except urllib.error.HTTPError as error:
            if error.code < 500 or attempt == 2:
                raise
        except urllib.error.URLError:
            if attempt == 2:
                raise
        time.sleep(2 * (attempt + 1))


def tested_sha(repo, run, jobs):
    """The sha a run tested: its lanes job's step name, else that job's log,
    else, for a pushed tag, the tag's commit. None when none of them says."""
    lanes_job = next((j for j in jobs if j.get("name") == "lanes"), None)
    if lanes_job:
        for step in lanes_job.get("steps") or []:
            m = STEP_SHA.match(step.get("name") or "")
            if m:
                return m.group(1)
        try:
            text = api(f"/repos/{repo}/actions/jobs/{lanes_job['id']}/logs").decode("utf8", "replace")
            m = LOG_SHA.search(text)
            if m:
                return m.group(1)
        except (urllib.error.URLError, OSError, ValueError) as error:
            log(f"run {run['id']}: its lanes job's log could not be read ({error})")
    if run.get("event") == "push" and SHA_RE.match(run.get("head_sha") or ""):
        return run["head_sha"]
    return None


def history_from_github(max_runs):
    """The completed battery runs, newest first, as [{id, sha, jobs}]. The sha
    is read lazily, for a run that holds a pass someone needs."""
    repo = os.environ.get("GITHUB_REPOSITORY")
    if not repo:
        raise RuntimeError("GITHUB_REPOSITORY is not set")
    current = os.environ.get("GITHUB_RUN_ID", "")
    data = json.loads(api(f"/repos/{repo}/actions/workflows/{WORKFLOW_FILE}/runs?status=completed&per_page={max_runs}"))
    runs = sorted(data.get("workflow_runs", []), key=lambda r: r.get("created_at", ""), reverse=True)
    for run in runs:
        if str(run.get("id")) == current:
            continue
        jobs, page = [], 1
        while True:
            chunk = json.loads(api(f"/repos/{repo}/actions/runs/{run['id']}/jobs?filter=latest&per_page=100&page={page}"))
            jobs += chunk.get("jobs", [])
            if len(jobs) >= chunk.get("total_count", 0) or not chunk.get("jobs"):
                break
            page += 1
        yield {"id": run["id"], "jobs": jobs, "sha": lambda run=run, jobs=jobs: tested_sha(repo, run, jobs)}


def history():
    max_runs = int(os.environ.get("BATTERY_BASES_MAX_RUNS", "50"))
    fixture = os.environ.get("BATTERY_BASES_HISTORY")
    if fixture:
        with open(fixture, encoding="utf8") as f:
            return json.load(f)[:max_runs]
    return history_from_github(max_runs)


# ── Which runs a lane passed in ─────────────────────────────────────────────


def ok(job):
    return job.get("status", "completed") == "completed" and job.get("conclusion") == "success"


def lane_passed(lane, jobs):
    """True when this run holds the whole lane and every part of it passed:
    the lane's one job, or every slice `lane i/n` for i in 1..n."""
    slice_re = re.compile(re.escape(lane) + r" (\d+)/(\d+)")
    bare = [j for j in jobs if j.get("name") == lane]
    slices = [(slice_re.fullmatch(j.get("name") or ""), j) for j in jobs]
    slices = [(m, j) for m, j in slices if m]
    if bare and not slices:
        return all(ok(j) for j in bare)
    if slices and not bare:
        counts = {int(m.group(2)) for m, _ in slices}
        if len(counts) != 1:
            return False
        n = counts.pop()
        present = {int(m.group(1)) for m, _ in slices}
        return present == set(range(1, n + 1)) and all(ok(j) for _, j in slices)
    return False


def bases_for(lanes):
    """{lane: {base, run, why}} from the history, newest run first."""
    out = {lane: {"base": None, "run": None, "why": "no passing run found"} for lane in lanes}
    wanted = set(lanes)
    scanned = 0
    try:
        for run in history():
            if not wanted:
                break
            scanned += 1
            jobs = run.get("jobs", [])
            passed = [lane for lane in sorted(wanted) if lane_passed(lane, jobs)]
            if not passed:
                continue
            sha = run.get("sha")
            sha = sha() if callable(sha) else sha
            if not sha or not SHA_RE.match(sha):
                log(f"run {run.get('id')}: its tested sha is unknown, so its passes cannot be bases")
                continue
            for lane in passed:
                out[lane] = {"base": sha, "run": run.get("id"), "why": f"passed in run {run.get('id')}"}
                wanted.discard(lane)
    except (urllib.error.URLError, OSError, ValueError, RuntimeError, KeyError) as error:
        log(f"the battery history could not be read ({error}); the lanes without a base run whole")
        for lane in wanted:
            out[lane]["why"] = "battery history unreadable"
        return out
    for lane in wanted:
        out[lane]["why"] = f"no passing run in the last {scanned} batteries"
    return out


# ── The plan ────────────────────────────────────────────────────────────────


def run_script(args, env_extra):
    env = dict(os.environ)
    env.pop("GITHUB_OUTPUT", None)
    env.update(env_extra)
    return subprocess.run(["bash", *args], cwd=ROOT, env=env, check=True, stdout=subprocess.PIPE, text=True).stdout


def matrix(filter_tokens, env_extra):
    """scripts/ci/battery-matrix.sh for these tokens: (entries, skipped)."""
    with tempfile.TemporaryDirectory() as side:
        out = run_script([os.path.join(ROOT, "scripts/ci/battery-matrix.sh"), ",".join(filter_tokens)],
                         {"BATTERY_MATRIX_SIDE": side, **env_extra})
        skipped_file = os.path.join(side, "skipped.json")
        skipped = json.load(open(skipped_file, encoding="utf8")) if os.path.exists(skipped_file) else []
    return json.loads(out), skipped


def changed_list(base, sha, changes_root):
    """The changed list against one base, computed once. None when it cannot be."""
    target = os.path.join(changes_root, base)
    listed = os.path.join(target, "changed.txt")
    if not os.path.exists(listed):
        try:
            run_script([os.path.join(ROOT, "scripts/ci/battery-changes.sh"), base, sha], {"BATTERY_CHANGES_DIR": target})
        except subprocess.CalledProcessError:
            return None
    return listed if os.path.exists(listed) else None


def plan(sha, lane_filter):
    side = os.environ.get("BATTERY_MATRIX_SIDE")
    changes_root = os.path.abspath(os.environ.get("BATTERY_CHANGES_ROOT", "battery-changes"))
    tokens = [t.strip() for t in lane_filter.split(",") if t.strip()]
    for name in ("BATTERY_CHANGED_SINCE", "TEST_ALL_CHANGED_FILES"):
        os.environ.pop(name, None)

    # The lanes this battery covers, in the full matrix's order, and the
    # filter tokens that name each (all of a lane when there is no filter).
    full, _ = matrix(tokens, {})
    lanes = list(dict.fromkeys(e["lane"] for e in full))
    tokens_of = {lane: [t for t in tokens if t.split(":", 1)[0] == lane] or [lane] for lane in lanes}
    bases = bases_for(lanes)

    groups = {}
    for lane in lanes:
        groups.setdefault(bases[lane]["base"], []).append(lane)
    entries, skipped = [], []
    for base, members in groups.items():
        listed = changed_list(base, sha, changes_root) if base else None
        if base and not listed:
            for lane in members:
                bases[lane].update(base=None, why=f"the files changed since {base} could not be listed")
        if not listed:
            for e in full:
                if e["lane"] in members:
                    entries.append({**e, "scope": "full", "reason": "no-base"})
            continue
        group_tokens = [t for lane in members for t in tokens_of[lane]]
        try:
            got, left_out = matrix(group_tokens, {"BATTERY_CHANGED_SINCE": base, "TEST_ALL_CHANGED_FILES": listed})
        except (subprocess.CalledProcessError, ValueError) as error:
            # The full matrix above accepted these tokens, so this is the
            # changed-files pass failing: the lanes run whole, never skipped.
            log(f"the matrix against {base} failed ({error}); {', '.join(members)} run whole")
            for lane in members:
                bases[lane].update(base=None, why=f"the matrix against {base} failed")
            entries += [{**e, "scope": "full", "reason": "no-base"} for e in full if e["lane"] in members]
            continue
        entries += [{**e, "since": base} for e in got]
        skipped += [{**s, "since": base} for s in left_out]

    order = {e["id"]: i for i, e in enumerate(full)}
    entries.sort(key=lambda e: order.get(e["id"], len(order)))
    lane_order = {lane: i for i, lane in enumerate(lanes)}
    skipped.sort(key=lambda s: lane_order.get(s["lane"], len(lane_order)))

    for lane in lanes:
        b = bases[lane]
        log(f"{lane:<26} {(b['base'] or 'none')[:12]:<12} {b['why']}")
    if side:
        os.makedirs(side, exist_ok=True)
        with open(os.path.join(side, "skipped.json"), "w", encoding="utf8") as f:
            json.dump(skipped, f, separators=(",", ":"))
        with open(os.path.join(side, "bases.json"), "w", encoding="utf8") as f:
            json.dump(bases, f, separators=(",", ":"))
    print(json.dumps(entries, separators=(",", ":")))


def main(argv):
    if len(argv) >= 2 and argv[1] == "bases":
        print(json.dumps(bases_for(argv[2:]), indent=1))
        return 0
    if len(argv) in (3, 4) and argv[1] == "plan":
        plan(argv[2], argv[3] if len(argv) == 4 else "")
        return 0
    print(__doc__.split("\n\n")[1], file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
