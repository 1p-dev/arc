#!/usr/bin/env python3
"""Which battery lanes a set of changed files can affect: the PATH STAGE.

    lane-scope.py changed --root <repo> --since <sha>
        Prints the files changed between <sha> and the working tree (tracked
        changes plus untracked files), one per line, then `#deleted: <path>`
        for each one that is gone. A change of permission bits alone is left
        out: it cannot alter what a lane compiles or runs, and pnpm chmods
        files at install (the same rule as test-all.sh's DRIFT check). An
        unresolvable <sha> exits 2, by name: a changed-files run with no base
        must never quietly become a full run, nor a skip.

    lane-scope.py scope --root <repo> --changed <file> [--hits-out <json>] < lanes.tsv
        Reads one lane per line, `<lane>\\t<dir>\\t<command>\\t<select spec>`,
        and prints `<lane>\\t<scope>` for each, where scope is one of

          full:<reason>   the lane runs whole: a change it cannot reason about
          candidate:<why> a graph lane that may be affected; the GRAPH STAGE
                          (scripts/ci/affected-tests.mjs) decides which tests
          skip:<reason>   nothing that changed can reach this lane

        With --hits-out it also writes, for each candidate lane, the test and
        helper files the reference, walker and rooted rules matched, the tests
        a changed snapshot belongs to, the lane package's support files that
        run code outside their import graph (a process, jiti, a worker), and
        the ones that import a module by a computed path -- the inputs the
        graph stage adds to vitest's own import graph.

The changed-files list is one repo-relative path per line. A line
`#force-all: <reason>` makes every lane full (scripts/ci/battery-changes.sh
writes it when the part of the workflow file that shapes a lane job differs
from the base's); a line `#deleted: <path>` says that path, also listed, is
gone; other `#` lines are comments.

THE RULE BEHIND EVERY RULE BELOW: an uncertainty resolves to FULL. A lane is
skipped only when nothing that changed can reach it; a graph lane is narrowed
only by vitest's own import graph, and then only to more than that graph shows
(the reference, walker, snapshot and opaque rules each ADD tests). Select specs
are declared per lane in scripts/test-all.sh (`set_select`); a lane that
declares none runs full:undeclared.

  roots:<glob>,...  the lane BUILDS or CHECKS what it reads (type-checks, lints,
                    builds, boot probes): full if a changed path matches a
                    root, skipped otherwise.
  graph:<root>,...  a vitest lane: the roots are its REACH, everything its
                    tests import. Full on a change in reach that import
                    tracing cannot see (manifests, configs, test support,
                    generated files, data files, a deleted module); a
                    candidate on a change of a module in reach, or one a test
                    names, walks, builds a path to from its own location, or
                    may load through a computed import(); skipped otherwise.
                    `read:<glob>` marks a path the tests only read (a
                    candidate only by those rules), and `full:<glob>` one
                    whose change makes the lane full.
  whole:<reason>    the lane runs whole in every changed-files run, whatever
                    changed: runtime-e2e, which a base run may not have run.
"""

import argparse
import json
import os
import posixpath
import re
import subprocess
import sys
import tempfile

# Paths that are prose and nothing reads at run time. They never make a lane
# full. A graph lane still applies the reference and walker rules to them, so
# a test that reads a skill or a README by name is still selected.
DOC_GLOBS = ["engram/**", "build-chat/**", "TODO.md", "*.md"]
# Prose paths that hold something a test runs. None today: the A2A peer
# fixture lives in fixtures/a2a-peer/, outside every doc glob.
NOT_DOC_GLOBS = []

# A change to any of these changes WHAT RUNS INSIDE A LANE JOB, so every lane
# is full. Only those (2026-10-31: the old `scripts/ci/**` glob reset every
# lane on almost every day's CI change, which decided how often anything was
# skipped): the lane runner and what it installs and checks, the matrix that
# sets each lane's timeout scale, slices and pool, and the graph stage that
# picks a candidate lane's tests. Not here, because they cannot change a lane's
# result: the summary (battery-summary.sh), how a battery finds its bases
# (battery-bases.py, battery-changes.sh), and the image smoke the UI build runs
# (ui-image-framing-smoke.sh, in ui-build.yml, never in a lane). The workflow
# file is not here either: the copy that runs comes from the default branch,
# not from the tested sha, so scripts/ci/battery-changes.sh compares its lane
# job and top-level `env:` with the base's and writes `#force-all:` when they
# differ.
GLOBAL_TRIGGERS = [
    "scripts/test-all.sh",
    "scripts/lane-scope.py",
    "scripts/ci/battery-run-lane.sh",
    "scripts/ci/battery-plan.sh",
    "scripts/ci/battery-artefacts.sh",
    "scripts/ci/must-run-tests.txt",
    "scripts/ci/battery-matrix.sh",
    "scripts/ci/affected-tests.mjs",
    "scripts/ci/opaque-edges.json",
    ".node-version",
    ".nvmrc",
]
# The typecheck lanes' known-red counts.
TYPECHECK_TRIGGERS = ["scripts/typecheck-baseline.txt"]

MODULE_EXTENSIONS = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
# Assets a test reaches by IMPORTING them, so vitest's graph carries them (a
# stylesheet, an icon). They are not read through fs by path the way JSON,
# YAML, Markdown or SQL is, so they do not force a lane full; a test that does
# read one by name is still caught by the reference and walker rules.
GRAPH_ASSET_EXTENSIONS = {
    ".css", ".scss", ".sass", ".less", ".svg", ".png", ".jpg", ".jpeg", ".gif",
    ".webp", ".avif", ".ico", ".woff", ".woff2", ".ttf", ".otf",
}

# Manifests and configs: what a package installs and how vitest, vite and
# TypeScript load it. Import tracing excludes node_modules and never sees a
# config, so a change to one of these in or ABOVE a lane's reach makes it full.
CONFIG_NAME_RES = [
    re.compile(r"^package\.json$"),
    re.compile(r"^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json)$"),
    re.compile(r"^pnpm-workspace\.yaml$"),
    re.compile(r"^\.npmrc$"),
    re.compile(r"^tsconfig.*\.json$"),
    re.compile(r"^vitest.*\.config\.[cm]?[jt]s$"),
    re.compile(r"^vite\.config\.[cm]?[jt]s$"),
    re.compile(r"^vitest\..*\.(d\.)?[cm]?[jt]s$"),
]
# Test support: setup files, helpers and fixtures are loaded in ways a test's
# own graph does not show (a setup file, a fixture read by path, a mock
# factory), so a change to one makes the lane full.
SUPPORT_DIR_NAMES = {"helpers", "test-helpers", "test-utils", "fixtures", "__mocks__", "__fixtures__"}
# The runner of the lanes that go through runtime/scripts/test-parallel.mjs:
# it decides which files each sub-lane runs.
TEST_PARALLEL_TRIGGERS = [
    "runtime/scripts/test-parallel*.mjs",
    "runtime/scripts/test-runner-manifest.mjs",
    "runtime/test/fixtures/test-parallel.behavior.json",
    "runtime/test/fixtures/test-timings.unit.json",
    "runtime/test/fixtures/test-memory-hotspots.unit.json",
]

# Which of a package's tracked files the reference and walker rules read: its
# tests and their support code.
SUPPORT_PATH_RE = re.compile(
    r"(^|/)(test|tests|__tests__|helpers|test-helpers|test-utils|test-support|testing|__mocks__|fixtures)/"
    r"|\.(test|spec|e2e|live)\.[cm]?[jt]sx?$"
    r"|test-helpers|test-utils|test-support|test-harness|\.mocks?\.[cm]?[jt]sx?$"
)
# A package that is ALL test code: every module in it is read.
WHOLE_TEST_PACKAGES = {"platform-tests"}
WALKER_RE = r"readdir|opendir|\bglob(Sync)?\b|fast-glob|tinyglobby|fdir"
# Code a test runs outside its import graph: a child process, a jiti load, a
# worker thread. A test (or test helper) that does any of these is selected on
# any change in its lane's reach.
OPAQUE_RE = r"child_process|\bexeca\b|createJiti|[\"']jiti[\"']|worker_threads|new Worker\("

# Basenames too common to identify a file by themselves.
COMMON_STEMS = {
    "index", "types", "type", "utils", "util", "config", "constants", "helpers", "helper",
    "readme", "package", "tsconfig", "main", "mod", "test", "setup", "schema", "common",
    "shared", "core", "base", "client", "server", "options", "errors", "error", "state",
    "store", "api", "app", "agents", "skill", "models", "model", "defaults", "default",
}


def glob_re(pattern):
    """A path glob: `**` crosses directories, `*` and `?` do not."""
    out = []
    i = 0
    while i < len(pattern):
        c = pattern[i]
        if pattern.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
            continue
        if pattern.startswith("**", i):
            out.append(".*")
            i += 2
            continue
        if c == "*":
            out.append("[^/]*")
        elif c == "?":
            out.append("[^/]")
        else:
            out.append(re.escape(c))
        i += 1
    return re.compile("^" + "".join(out) + "$")


_GLOB_CACHE = {}


def matches(path, pattern):
    if pattern not in _GLOB_CACHE:
        _GLOB_CACHE[pattern] = glob_re(pattern)
    return bool(_GLOB_CACHE[pattern].match(path))


def matches_any(path, patterns):
    return any(matches(path, p) for p in patterns)


def is_doc(path):
    return matches_any(path, DOC_GLOBS) and not matches_any(path, NOT_DOC_GLOBS)


def root_base(root):
    """The literal directory a reach root starts with: `runtime/src/**` -> `runtime/src`."""
    parts = []
    for seg in root.split("/"):
        if any(ch in seg for ch in "*?["):
            break
        parts.append(seg)
    return "/".join(parts)


def in_reach(path, reach):
    return matches_any(path, reach)


def config_reaches(path, reach):
    """A manifest or config in, or in a directory ABOVE, one of the reach roots."""
    name = path.rsplit("/", 1)[-1]
    if not any(r.match(name) for r in CONFIG_NAME_RES):
        return False
    directory = path.rsplit("/", 1)[0] if "/" in path else ""
    for root in reach:
        if matches(path, root):
            return True
        base = root_base(root)
        if directory == "" or base == directory or base.startswith(directory + "/"):
            return True
    return False


def ext_of(path):
    name = path.rsplit("/", 1)[-1]
    if name.endswith(".d.ts") or name.endswith(".d.mts") or name.endswith(".d.cts"):
        return ".ts"
    dot = name.rfind(".")
    return name[dot:].lower() if dot > 0 else ""


def is_generated(path):
    return bool(re.search(r"(^|/)(\.?generated)/|\.generated\.", path))


def is_support(path):
    segs = path.split("/")[:-1]
    return any(s in SUPPORT_DIR_NAMES for s in segs)


def snapshot_test(path):
    """`a/__snapshots__/x.test.ts.snap` belongs to `a/x.test.ts`."""
    m = re.match(r"^(.*/)?__snapshots__/(.+)\.snap$", path)
    if not m:
        return None
    return (m.group(1) or "") + m.group(2)


def read_changed(path):
    """The changed paths, the `#force-all:` reason if any, and the paths the
    list marks `#deleted:` (each also listed as a changed path)."""
    files, force, deleted = [], "", set()
    with open(path, encoding="utf-8", errors="replace") as fh:
        for raw in fh:
            line = raw.rstrip("\n").rstrip("\r")
            if not line.strip():
                continue
            if line.startswith("#force-all:"):
                force = line.split(":", 1)[1].strip() or "forced"
                continue
            if line.startswith("#deleted:"):
                deleted.add(line.split(":", 1)[1].strip())
                continue
            if line.startswith("#"):
                continue
            files.append(line.strip())
    return files, force, deleted


def token(text):
    """A scope reason travels as one whitespace-free token."""
    return re.sub(r"\s+", "_", text.strip())


def git(root, *args, check=True):
    return subprocess.run(
        ["git", "-C", root, *args], capture_output=True, text=True, check=check
    )


# ── changed ──────────────────────────────────────────────────────────────────


def cmd_changed(args):
    root = args.root
    probe = git(root, "rev-parse", "--verify", "--quiet", args.since + "^{commit}", check=False)
    if probe.returncode != 0:
        print(
            f"lane-scope: cannot resolve '{args.since}' to a commit. A changed-files run needs a base it can "
            "read; fetch it, or name a sha this checkout has.",
            file=sys.stderr,
        )
        return 2
    since = probe.stdout.strip()
    # NUL-separated and unquoted: git C-quotes a path holding a non-ASCII byte,
    # a quote or a backslash, and a quoted path matches no glob, so the lane
    # that owns it would read as unchanged.
    def z(*argv):
        return git(root, "-c", "core.quotePath=false", *argv).stdout.split("\0")

    status = {}
    words = z("diff", "--name-status", "-z", "--no-renames", since)
    i = 0
    while i + 1 < len(words) and words[i]:
        status[words[i + 1]] = words[i]
        i += 2
    numstat = {}
    for rec in z("diff", "--numstat", "-z", "--no-renames", since):
        parts = rec.split("\t")
        if len(parts) >= 3:
            numstat[parts[2]] = (parts[0], parts[1])
    out = []
    for path, st in sorted(status.items()):
        # Permission bits alone: `M` with no line added or removed.
        if st == "M" and numstat.get(path) == ("0", "0"):
            continue
        out.append(path)
    untracked = z("ls-files", "-z", "--others", "--exclude-standard")
    out.extend(p for p in untracked if p and p not in status)
    paths = sorted(set(out))
    if any("\n" in p for p in paths):
        # One path a line cannot hold a newline: every lane runs whole.
        sys.stdout.write("#force-all: a changed path holds a newline\n")
        paths = [p for p in paths if "\n" not in p]
    sys.stdout.write("".join(p + "\n" for p in paths))
    # A deleted module is in no test's import graph any more (vitest drops a
    # dependency that does not exist), so the path stage is told by name.
    sys.stdout.write("".join(f"#deleted: {p}\n" for p in paths if status.get(p) == "D"))
    return 0


# ── scope ────────────────────────────────────────────────────────────────────


def parse_select(spec):
    """`roots:<glob>,...` or `graph:<root>,...`. A graph root is the lane's
    import reach; `read:<glob>` is a path its tests only READ (a file, a walked
    directory), which can make the lane a candidate only through the reference
    and walker rules; `full:<glob>` makes the lane full whenever it changes."""
    if not spec:
        return None, {}
    if ":" not in spec:
        return "bad", {}
    kind, rest = spec.split(":", 1)
    if kind == "whole":
        return ("whole", {"reason": rest}) if rest and not re.search(r"[\s,]", rest) else ("bad", {})
    parts = [r for r in rest.split(",") if r]
    if kind not in ("graph", "roots") or not parts:
        return "bad", {}
    roots = {"reach": [], "read": [], "full": []}
    for part in parts:
        if part.startswith("read:"):
            roots["read"].append(part[5:])
        elif part.startswith("full:"):
            roots["full"].append(part[5:])
        else:
            roots["reach"].append(part)
    if kind == "roots" and (roots["read"] or roots["full"]):
        return "bad", {}
    return kind, roots


ENV_WORD = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
# vitest flags whose value is the next word.
VITEST_VALUE_FLAGS = {
    "-c", "--config", "-r", "--root", "--dir", "--reporter", "--outputFile", "--pool", "--project",
    "--environment", "--shard", "--exclude", "-t", "--testNamePattern", "--maxWorkers", "--minWorkers",
    "--testTimeout", "--hookTimeout", "--bail", "--retry", "--sequence", "--mode", "--changed",
}


def resolve_command(root, directory, command):
    """Follows `pnpm <script>` / `npm test` / `npm run <script> -- ...` through
    the package's scripts to what runs: ("test-parallel", env, args),
    ("vitest", env, argv) or None for anything else."""
    try:
        with open(os.path.join(root, directory, "package.json"), encoding="utf-8") as fh:
            scripts = json.load(fh).get("scripts", {})
    except (OSError, ValueError):
        scripts = {}
    env = {}

    def split(words):
        i = 0
        while i < len(words) and ENV_WORD.match(words[i]):
            k, v = words[i].split("=", 1)
            env[k] = v
            i += 1
        return words[i:]

    words = split(command.split())
    for _ in range(6):
        if words[:2] == ["node", "scripts/test-parallel.mjs"]:
            return ("test-parallel", env, words[2:])
        if words[:1] == ["vitest"]:
            return ("vitest", env, words[1:])
        if words[:2] in (["pnpm", "vitest"], ["npx", "vitest"]):
            return ("vitest", env, words[2:])
        script, extra = None, []
        if words[:1] == ["pnpm"] and len(words) > 1:
            at = 2 if words[1] == "run" else 1
            script, extra = (words[at] if len(words) > at else None), words[at + 1:]
            if extra[:1] == ["--"]:
                extra = extra[1:]
        elif words[:2] == ["npm", "test"]:
            script, extra = "test", words[3:] if words[2:3] == ["--"] else []
        elif words[:2] == ["npm", "run"] and len(words) > 2:
            script, extra = words[2], words[4:] if words[3:4] == ["--"] else []
        body = scripts.get(script) if script else None
        if not body or any(ch in body for ch in "|&;"):
            return None
        words = split(body.split()) + extra
    return None


def resolves_to_test_parallel(root, directory, command):
    """Is the lane's command runtime's test-parallel runner, through its package.json?"""
    resolved = resolve_command(root, directory, command)
    return bool(resolved) and resolved[0] == "test-parallel"


VITEST_DEFAULT_CONFIGS = (
    "vitest.config.ts",
    "vitest.config.mts",
    "vitest.config.cts",
    "vitest.config.js",
    "vitest.config.mjs",
    "vitest.config.cjs",
    "vite.config.ts",
    "vite.config.mts",
    "vite.config.cts",
    "vite.config.js",
    "vite.config.mjs",
    "vite.config.cjs",
)


def expand_braces(pattern):
    """Expand non-nested `{a,b}` brace groups in a glob, or None if negated/malformed."""
    if not pattern or pattern.startswith("!"):
        return None
    if pattern.startswith("./"):
        pattern = pattern[2:]
    out = [""]
    i = 0
    while i < len(pattern):
        c = pattern[i]
        if c == "{":
            j = pattern.find("}", i + 1)
            if j < 0 or "{" in pattern[i + 1 : j]:
                return None
            alts = pattern[i + 1 : j].split(",")
            out = [prefix + alt for prefix in out for alt in alts]
            if len(out) > 64:
                return None
            i = j + 1
        elif c == "}":
            return None
        else:
            out = [prefix + c for prefix in out]
            i += 1
    return out


def _strip_js_comments(text):
    """Replace JS/TS comments with spaces while keeping string literals intact."""
    out = []
    i = 0
    n = len(text)
    quote = None
    while i < n:
        c = text[i]
        if quote:
            out.append(c)
            if c == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if c == quote:
                quote = None
            i += 1
            continue
        if c in "\"'`":
            quote = c
            out.append(c)
            i += 1
            continue
        if c == "/" and i + 1 < n and text[i + 1] == "/":
            i += 2
            while i < n and text[i] != "\n":
                i += 1
            out.append(" ")
            continue
        if c == "/" and i + 1 < n and text[i + 1] == "*":
            j = text.find("*/", i + 2)
            if j < 0:
                break
            out.append(" ")
            i = j + 2
            continue
        out.append(c)
        i += 1
    return "".join(out)


def _skip_js_string(text, i):
    """Advance past a JS/TS string literal starting at text[i], returning index after closing quote."""
    quote = text[i]
    i += 1
    n = len(text)
    while i < n:
        c = text[i]
        if c == "\\" and i + 1 < n:
            i += 2
            continue
        if c == quote:
            return i + 1
        i += 1
    return n


def _parse_literal_string_array(text, i):
    """Parse `[ "a", 'b', ... ]` starting at `[` -> (items, next_index) or (None, i)."""
    n = len(text)
    if i >= n or text[i] != "[":
        return None, i
    i += 1
    items = []
    while i < n:
        while i < n and text[i].isspace():
            i += 1
        if i >= n:
            return None, i
        if text[i] == "]":
            return items, i + 1
        if text[i] not in ("'", '"'):
            return None, i
        end = _skip_js_string(text, i)
        if end > n or text[end - 1] != text[i]:
            return None, i
        raw = text[i + 1 : end - 1]
        if "\\" in raw:
            return None, i
        items.append(raw)
        i = end
        while i < n and text[i].isspace():
            i += 1
        if i < n and text[i] == ",":
            i += 1
        elif i < n and text[i] == "]":
            return items, i + 1
        else:
            return None, i
    return None, i


def vitest_config_include(root, directory, config_arg=None):
    """Static `test.include` globs from the lane's vitest config, or None when
    the config is missing, dynamic, or sets `dir`/`projects`/`workspace`/spread.
    Fail-closed: any uncertainty returns None so nothing is narrowed out."""
    pkg_dir = os.path.join(root, directory)
    if config_arg:
        cfg_path = os.path.join(pkg_dir, config_arg)
        if not os.path.isfile(cfg_path):
            return None
    else:
        cfg_path = next(
            (os.path.join(pkg_dir, name) for name in VITEST_DEFAULT_CONFIGS if os.path.isfile(os.path.join(pkg_dir, name))),
            None,
        )
        if not cfg_path:
            return None
    try:
        with open(cfg_path, encoding="utf-8", errors="replace") as fh:
            clean = _strip_js_comments(fh.read())
    except OSError:
        return None

    # Find every `test: {` outside strings; require a single unambiguous block.
    n = len(clean)
    test_starts = []
    i = 0
    while i < n:
        c = clean[i]
        if c in "\"'`":
            i = _skip_js_string(clean, i)
            continue
        if clean.startswith("test", i):
            prev_ok = i == 0 or not (clean[i - 1].isalnum() or clean[i - 1] in "_$.")
            j = i + 4
            if prev_ok and (j >= n or not (clean[j].isalnum() or clean[j] in "_$")):
                while j < n and clean[j].isspace():
                    j += 1
                if j < n and clean[j] == ":":
                    j += 1
                    while j < n and clean[j].isspace():
                        j += 1
                    if j < n and clean[j] == "{":
                        test_starts.append(j + 1)
                        i = j + 1
                        continue
        i += 1
    if len(test_starts) != 1:
        return None

    # Walk direct properties (depth == 1) of `test: { ... }`.
    i = test_starts[0]
    depth = 1
    expect_key = True
    includes = None
    while i < n and depth > 0:
        c = clean[i]
        if c.isspace():
            i += 1
            continue
        if c in "\"'`":
            if depth == 1 and expect_key:
                # Quoted property key: parse only if needed, otherwise skip.
                end = _skip_js_string(clean, i)
                key = clean[i + 1 : end - 1]
                j = end
                while j < n and clean[j].isspace():
                    j += 1
                if j < n and clean[j] == ":":
                    if key in ("dir", "root", "projects", "workspace", "includeSource", "include"):
                        return None
                    expect_key = False
                    i = j + 1
                    continue
                i = end
                continue
            i = _skip_js_string(clean, i)
            continue
        if depth == 1 and expect_key:
            if c == "}":
                depth = 0
                break
            if clean.startswith("...", i):
                return None
            m = re.match(r"[A-Za-z_$][\w$]*", clean[i:])
            if m:
                key = m.group(0)
                j = i + len(key)
                while j < n and clean[j].isspace():
                    j += 1
                if j < n and clean[j] == ":":
                    if key in ("dir", "root", "projects", "workspace", "includeSource"):
                        return None
                    expect_key = False
                    i = j + 1
                    if key == "include":
                        if includes is not None:
                            return None
                        while i < n and clean[i].isspace():
                            i += 1
                        items, next_i = _parse_literal_string_array(clean, i)
                        if not items:
                            return None
                        while next_i < n and clean[next_i].isspace():
                            next_i += 1
                        if next_i >= n or clean[next_i] not in (",", "}"):
                            return None
                        expanded = []
                        for pat in items:
                            pats = expand_braces(pat)
                            if not pats:
                                return None
                            expanded.extend(pats)
                        includes = expanded
                        i = next_i
                    continue
                # Shorthand property (e.g. `include,` or `dir,`).
                if key in ("include", "dir", "root", "projects", "workspace", "includeSource"):
                    return None
                expect_key = False
                i = j
                continue
        if c in "{[(":
            depth += 1
        elif c in "}])":
            depth -= 1
            if depth == 0:
                break
        elif c == "," and depth == 1:
            expect_key = True
        i += 1
    return includes if depth == 0 and includes else None


def lane_members(root, directory, command):
    """The test files this lane collects, as a predicate on a repo path, read
    from the lane's own command and vitest config: test-parallel's own plan
    (its JSON listing runs with node alone, no install), or a vitest run's
    positional filters, --dir, --exclude, and static `test.include`. None when
    nothing narrows it -- then any test may be the lane's."""
    resolved = resolve_command(root, directory, command)
    if not resolved:
        return None
    kind, env, args = resolved
    base = directory.rstrip("/") + "/"
    if kind == "test-parallel":
        run_env = {**os.environ, **env, "PLAYER_ONE_TEST_LIST_LANES": "json"}
        for k in ("PLAYER_ONE_TEST_SHARDS", "PLAYER_ONE_TEST_SHARD_INDEX", "PLAYER_ONE_TEST_SELECT_FILE"):
            run_env.pop(k, None)
        try:
            out = subprocess.run(
                ["node", "scripts/test-parallel.mjs", *args],
                cwd=os.path.join(root, directory), env=run_env, capture_output=True, text=True, check=True,
            ).stdout
            plan = json.loads(out)
        except (OSError, subprocess.CalledProcessError, ValueError):
            return None
        files = set()
        for entry in plan:
            listed = (entry.get("includeFiles") or []) + (entry.get("filters") or [])
            if not listed:
                return None
            files.update(base + f for f in listed)
        return lambda p: p in files
    words = args[1:] if args[:1] == ["run"] else args
    positionals, excludes, test_dir, config_arg = [], [], None, None
    i = 0
    while i < len(words):
        w = words[i]
        if w.startswith("-"):
            if w == "--dir" and i + 1 < len(words):
                test_dir = words[i + 1]
            elif w.startswith("--dir="):
                test_dir = w.split("=", 1)[1]
            elif w in ("-c", "--config") and i + 1 < len(words):
                config_arg = words[i + 1]
            elif w.startswith("--config="):
                config_arg = w.split("=", 1)[1]
            elif w.startswith("-c="):
                config_arg = w.split("=", 1)[1]
            elif w == "--exclude" and i + 1 < len(words):
                excludes.append(words[i + 1])
            elif w.startswith("--exclude="):
                excludes.append(w.split("=", 1)[1])
            if "=" not in w and w in VITEST_VALUE_FLAGS:
                i += 1
        else:
            positionals.append(w)
        i += 1
    config_include = None if test_dir else vitest_config_include(root, directory, config_arg)
    exclude_globs = []
    for pat in excludes:
        expanded = expand_braces(pat)
        if expanded:
            exclude_globs.extend(expanded)
    if not (positionals or test_dir or config_include or exclude_globs):
        return None
    # vitest's own rule: a positional filter matches a file whose path contains it.
    lowered = [x.lower() for x in positionals]
    dir_prefix = test_dir.strip("/") + "/" if test_dir else None

    def matches_lane(p):
        if not p.startswith(base):
            return False
        rel = p[len(base):]
        if config_include and not matches_any(rel, config_include):
            return False
        if dir_prefix and not rel.startswith(dir_prefix):
            return False
        if lowered and not any(x in rel.lower() for x in lowered):
            return False
        if exclude_globs and matches_any(rel, exclude_globs):
            return False
        return True

    return matches_lane


TEST_FILE_RE = re.compile(r"\.(test|spec)\.[cm]?[jt]sx?$")


_HAS_GNU_GREP = None
_GNU_GREP_ARG_BYTES = 512 * 1024


def _has_gnu_grep():
    global _HAS_GNU_GREP
    if _HAS_GNU_GREP is None:
        try:
            r = subprocess.run(["grep", "--version"], capture_output=True, text=True, check=False)
            _HAS_GNU_GREP = r.returncode == 0 and "GNU grep" in r.stdout
        except OSError:
            _HAS_GNU_GREP = False
    return _HAS_GNU_GREP


def _chunk_paths(paths, max_bytes=_GNU_GREP_ARG_BYTES):
    chunk, size = [], 0
    for path in paths:
        step = len(path.encode("utf-8", errors="surrogateescape")) + 1
        if chunk and size + step > max_bytes:
            yield chunk
            chunk, size = [], 0
        chunk.append(path)
        size += step
    if chunk:
        yield chunk


class Package:
    """A lane package's tracked tests and support files, read once."""

    def __init__(self, root, directory):
        self.root = root
        self.dir = directory.rstrip("/")
        listed = git(root, "ls-files", "-z", "--", self.dir).stdout.split("\0")
        whole = self.dir in WHOLE_TEST_PACKAGES
        self.modules = [p for p in listed if p and ext_of(p) in MODULE_EXTENSIONS and "/node_modules/" not in p]
        self.files = [
            p for p in self.modules
            if whole or SUPPORT_PATH_RE.search(p[len(self.dir) + 1:] if p.startswith(self.dir + "/") else p)
        ]
        self._files_set = set(self.files)
        self._modules_set = set(self.modules)
        self._walkers = None
        self._opaque = None
        self._dynamic = None
        self._walker_modules = None
        self._rooted = None
        self._grep_cache = {}

    def read(self, rel):
        try:
            with open(os.path.join(self.root, rel), encoding="utf-8", errors="replace") as fh:
                return fh.read()
        except OSError:
            return ""

    def _gnu_grep_fixed(self, pats, search_files):
        """GNU grep -F -f uses Aho-Corasick/kwset (O(corpus)), whereas git grep
        evaluates large fixed pattern files linearly (~20 min vs ~2 s on a
        release-size diff with 100k+ reference patterns)."""
        existing = [f for f in search_files if os.path.isfile(os.path.join(self.root, f))]
        if not existing:
            return set()
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile("w", encoding="utf-8", delete=False) as tf:
                tmp_path = tf.name
                tf.write("\n".join(pats) + "\n")
            env = {**os.environ, "LC_ALL": "C"}
            hits = set()
            for chunk in _chunk_paths(existing):
                r = subprocess.run(
                    ["grep", "-l", "-F", "-f", tmp_path, "--", *chunk],
                    cwd=self.root,
                    env=env,
                    capture_output=True,
                    text=True,
                    errors="replace",
                    check=False,
                )
                if r.returncode not in (0, 1):
                    return None
                hits.update(p for p in r.stdout.splitlines() if p)
            return hits
        except OSError:
            return None
        finally:
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    def grep(self, fixed=None, regex=None, files=None):
        """The files among `files` (default: the package's tests and support)
        holding any of the fixed strings, or matching the regex. One grep
        over the package, cached: every lane of a package asks the same
        question about the same change."""
        files = self.files if files is None else files
        if not files or (fixed is not None and not fixed):
            return []
        if fixed is not None:
            files_set = set(files)
            if files_set.issubset(self._files_set):
                scope_kind, search_files = "files", self.files
            elif files_set.issubset(self._modules_set):
                scope_kind, search_files = "modules", self.modules
            else:
                scope_kind, search_files = "all", None
            key = ("F", scope_kind, tuple(fixed))
        else:
            scope_kind, search_files = "all", None
            key = ("E", regex)
        if key not in self._grep_cache:
            hits = None
            if fixed is not None and search_files is not None and len(fixed) > 64 and _has_gnu_grep():
                pats = [p for p in fixed if p and "\n" not in p]
                if len(pats) == len(fixed):
                    hits = self._gnu_grep_fixed(pats, search_files)
            if hits is None:
                if fixed is not None:
                    cmd = ["grep", "-l", "-F", "-f", "-", "--", self.dir]
                    stdin = "\n".join(fixed) + "\n"
                else:
                    cmd = ["grep", "-l", "-E", regex, "--", self.dir]
                    stdin = None
                # A literal pathspec: the package directory, never a glob.
                r = subprocess.run(
                    ["git", "-C", self.root, "--literal-pathspecs", *cmd],
                    input=stdin,
                    capture_output=True,
                    text=True,
                )
                if r.returncode not in (0, 1):
                    raise RuntimeError(f"git grep failed: {r.stderr.strip()}")
                hits = {p for p in r.stdout.splitlines() if p}
            self._grep_cache[key] = hits
        hits = self._grep_cache[key]
        return sorted(f for f in files if f in hits)

    @property
    def walkers(self):
        if self._walkers is None:
            self._walkers = self.grep(regex=WALKER_RE)
        return self._walkers

    @property
    def opaque(self):
        if self._opaque is None:
            self._opaque = self.grep(regex=OPAQUE_RE)
        return self._opaque

    @property
    def dynamic(self):
        """Tests and support files that import a module by a path computed at
        run time (`import(/* @vite-ignore */ path.join(uiLib, "x.ts"))`). vite
        cannot follow such an import, so nothing the loaded module imports in
        turn is in the test's graph."""
        if self._dynamic is None:
            self._dynamic = [f for f in self.grep(regex=r"import\(|@vite-ignore") if computed_import(self.read(f))]
        return self._dynamic

    @property
    def walker_modules(self):
        """Every module of the package that walks a directory, product code
        included: a test that hands one a root walks that root."""
        if self._walker_modules is None:
            self._walker_modules = set(self.grep(regex=WALKER_RE, files=self.modules))
        return self._walker_modules

    @property
    def rooted(self):
        """For each test and support file, the paths it builds from its own
        location (rooted_paths), with whether it walks: by itself, or through
        a module it imports directly."""
        if self._rooted is None:
            self._rooted = {}
            walkers = set(self.walkers)
            for f in self.grep(regex=r"import\.meta\.(url|dirname)|__dirname"):
                text = self.read(f)
                always, walked = rooted_paths(self.root, self.dir, f, text)
                if not always and not walked:
                    continue
                walks = f in walkers or any(m in self.walker_modules for m in relative_imports(self.root, f, text))
                self._rooted[f] = (always, walked, walks)
        return self._rooted


def computed_import(text):
    """Does the text import a module by a path that is not a literal?"""
    if "@vite-ignore" in text:
        return True
    for m in re.finditer(r"\bimport\(", text):
        i = m.end()
        while True:
            while i < len(text) and text[i].isspace():
                i += 1
            if text.startswith("/*", i):
                j = text.find("*/", i + 2)
                if j < 0:
                    return True
                i = j + 2
                continue
            if text.startswith("//", i):
                j = text.find("\n", i)
                i = len(text) if j < 0 else j
                continue
            break
        if i >= len(text):
            continue
        c = text[i]
        if c in "\"')":
            continue
        if c == "`":
            j = text.find("`", i + 1)
            if j >= 0 and "${" not in text[i:j]:
                continue
        return True
    return False


def _split_args(text, start):
    """The top-level arguments of the call whose `(` is at text[start - 1],
    as source strings, or None when the call does not close."""
    args, depth, cur, i, quote = [], 0, [], start, None
    while i < len(text):
        c = text[i]
        if quote:
            cur.append(c)
            if c == "\\" and i + 1 < len(text):
                cur.append(text[i + 1])
                i += 2
                continue
            if c == quote:
                quote = None
        elif c in "\"'`":
            quote = c
            cur.append(c)
        elif c in "([{":
            depth += 1
            cur.append(c)
        elif c in ")]}":
            if depth == 0:
                args.append("".join(cur).strip())
                return [a for a in args if a]
            depth -= 1
            cur.append(c)
        elif c == "," and depth == 0:
            args.append("".join(cur).strip())
            cur = []
        else:
            cur.append(c)
        i += 1
    return None


_SELF_DIR = re.compile(
    r"^(?:import\.meta\.dirname|__dirname"
    r"|(?:path\.)?dirname\(\s*(?:url\.)?fileURLToPath\(\s*import\.meta\.url\s*\)\s*\))$"
)
_URL = re.compile(r"new URL\(\s*([\"'])([^\"'`$]*)\1\s*,\s*import\.meta\.url\s*\)")
_LITERAL = re.compile(r"^([\"'])(.*)\1$", re.S)


def _eval_path(expr, here, known):
    """A path expression built from the file's own location, as
    ("path", <repo path>) for a literal one, ("prefix", <repo dir>) for one
    that goes on past what the source spells (a template hole, a variable),
    or None when it does not start from the file's location."""
    expr = expr.strip()
    expr = re.sub(r"^(?:url\.)?fileURLToPath\((.*)\)$", r"\1", expr, flags=re.S).strip()
    expr = re.sub(r"\.(?:pathname|href)$", "", expr)
    if _SELF_DIR.match(expr):
        return ("path", here)
    if re.match(r"^[A-Za-z_$][\w$]*$", expr):
        return known.get(expr)
    m = _URL.match(expr)
    if m and m.end() == len(expr):
        return ("path", posixpath.normpath(posixpath.join(here, m.group(2) or ".")))
    m = re.match(r"^(?:path\.)?(?:join|resolve)\(", expr)
    if not m:
        return None
    args = _split_args(expr, m.end())
    if not args:
        return None
    cur = _eval_path(args[0], here, known)
    if cur is None or cur[0] == "prefix":
        return cur
    path = cur[1]
    for arg in args[1:]:
        lit = _LITERAL.match(arg)
        if lit is None and arg.startswith("`") and arg.endswith("`") and "${" not in arg:
            lit = re.match(r"^(`)(.*)`$", arg, re.S)
        if lit is not None:
            if lit.group(2).startswith("/"):
                return None
            path = posixpath.normpath(posixpath.join(path, lit.group(2)))
            continue
        if arg.startswith("`"):
            head = arg[1:].split("${", 1)[0]
            head = head.rsplit("/", 1)[0] if "/" in head else ""
            return ("prefix", posixpath.normpath(posixpath.join(path, head)))
        return ("prefix", path)
    return ("path", path)


def rooted_paths(root, package_dir, rel, text):
    """The paths a file builds from its own location: `new URL("../../",
    import.meta.url)`, `path.join(__dirname, "..", "fixtures")`, a name bound
    to one of those, and a template hole on the end (`recipes/${name}.json`).
    Returns (always, walked): directories it reads an unknown file from (a
    template hole) and files it names, which count on any change under them;
    and the literal directories, which count only for a file that walks.

    A directory at or above the lane's package root is left out: a test that
    builds every path from the repository root names the subdirectory it reads,
    and that name is the reference and walker rules' business."""
    here = posixpath.dirname(rel)
    known = {}
    assign = re.compile(r"\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*")
    for _ in range(2):
        for m in assign.finditer(text):
            end = text.find(";", m.end())
            nl = text.find("\n\n", m.end())
            stop = min(x for x in (end, nl, len(text)) if x >= 0)
            value = _eval_path(text[m.end():stop], here, known)
            if value is not None:
                known[m.group(1)] = value
    found = list(known.values())
    for m in re.finditer(r"(?:\bpath\.)?\b(?:join|resolve)\(|new URL\(", text):
        if m.group(0).startswith("new URL"):
            um = _URL.match(text, m.start())
            if um:
                found.append(("path", posixpath.normpath(posixpath.join(here, um.group(2) or "."))))
            continue
        args = _split_args(text, m.end())
        if args:
            value = _eval_path(text[m.start():m.end()] + ", ".join(args) + ")", here, known)
            if value is not None:
                found.append(value)
    pkg = package_dir.rstrip("/")
    always, walked = set(), set()
    for kind, path in found:
        if path in (".", "") or path.startswith("../") or path == ".." or pkg == path or pkg.startswith(path + "/"):
            continue
        if kind == "prefix":
            always.add(path)
        elif os.path.isdir(os.path.join(root, path)):
            walked.add(path)
        else:
            always.add(path)
    return sorted(always), sorted(walked)


IMPORT_SPEC = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)["'](\.{1,2}/[^"']+)["']""")


def relative_imports(root, rel, text):
    """The package files a module imports by a relative specifier."""
    here = posixpath.dirname(rel)
    out = []
    for m in IMPORT_SPEC.finditer(text):
        target = posixpath.normpath(posixpath.join(here, m.group(1)))
        stem = re.sub(r"\.(?:[cm]?js|jsx)$", "", target)
        for cand in (
            target,
            *(stem + e for e in (".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx")),
            *(target + "/index" + e for e in (".ts", ".tsx", ".js", ".mjs")),
        ):
            if os.path.isfile(os.path.join(root, cand)):
                out.append(cand)
                break
    return out


def without_ext(path):
    name = path.rsplit("/", 1)[-1]
    return path[: len(path) - len(name) + name.rfind(".")] if name.rfind(".") > 0 else path


def distinctive(name):
    """A basename specific enough to identify its file on its own."""
    stem = name.split(".", 1)[0]
    if len(stem) < 6 or stem.lower() in COMMON_STEMS:
        return False
    return len(stem) >= 10 or bool(re.search(r"[-_]", stem))


def reference_patterns(path, package_dir):
    """The strings by which a test can name a changed file: its repo path, its
    path inside the lane's package, its directory and basename, and its
    basename alone when that is distinctive. A module is also named the way an
    import names it -- `foo.js` for `foo.ts`, or no extension at all before the
    closing quote -- and only that way: a bare stem would match every word that
    starts with it (`TODO` in every file with a to-do)."""
    forms = {path}
    prefix = package_dir.rstrip("/") + "/"
    if path.startswith(prefix):
        forms.add(path[len(prefix):])
    segs = path.split("/")
    if len(segs) >= 2:
        forms.add(segs[-2] + "/" + segs[-1])
    if distinctive(segs[-1]):
        forms.add(segs[-1])
    module = ext_of(path) in MODULE_EXTENSIONS
    pats = set()
    for form in forms:
        pats.add(form)
        if module:
            stem = without_ext(form)
            for suffix in (".js", ".mjs", ".cjs", ".jsx", '"', "'", "`"):
                pats.add(stem + suffix)
    return {p for p in pats if len(p) >= 5}


def walker_patterns(path, package_dir):
    """Every way a walker can name a directory it walks that holds `path`: the
    directory's path (two segments or more, from the repository root or from
    the lane's package) where the string ENDS -- `join(ROOT, "ui/src")`,
    `"../../runtime/src/ui-cards/recipes/fixtures"` -- or a top-level directory
    as a bare quoted segment, `join(root, "src")`.

    A string that only STARTS with the directory names one file inside it
    (`"runtime/src/catalog/models/index.jsonc"`), not the directory, so it is
    not a walk of it: matching on the prefix made the UI's tests candidates for
    every runtime change because one of them reads one catalogue file."""
    dirs = set()
    segs = path.split("/")[:-1]
    for k in range(2, len(segs) + 1):
        dirs.add("/".join(segs[:k]))
    tops = set()
    if segs:
        tops.add(segs[0])
    prefix = package_dir.rstrip("/") + "/"
    if path.startswith(prefix):
        rel_segs = path[len(prefix):].split("/")[:-1]
        for k in range(2, len(rel_segs) + 1):
            dirs.add("/".join(rel_segs[:k]))
        if rel_segs:
            tops.add(rel_segs[0])
    pats = set()
    for d in dirs:
        for end in ('"', "'", "`", '/"', "/'", "/`"):
            pats.add(d + end)
    for top in tops:
        for q in ('"', "'", "`"):
            pats.add(f"{q}{top}{q}")
            pats.add(f"{q}{top}/{q}")
    return pats


def decide_roots(lane, roots, changed):
    for p in changed:
        if matches_any(p, roots):
            return f"full:{token('root=' + p)}"
    return "skip:no-change-in-roots"


def _graph_full_reason(p, roots, is_tp, deleted, collects):
    """If changed path `p` makes a graph lane run whole, return its `full:...` scope; else None."""
    if is_doc(p):
        return None
    if matches_any(p, roots["full"]):
        return f"full:{token('trigger=' + p)}"
    reach = roots["reach"]
    inside = in_reach(p, reach)
    if config_reaches(p, reach):
        return f"full:{token('config=' + p)}"
    if not inside:
        return None
    if is_tp and matches_any(p, TEST_PARALLEL_TRIGGERS):
        return f"full:{token('test-runner=' + p)}"
    if is_support(p):
        return f"full:{token('test-support=' + p)}"
    if is_generated(p):
        return f"full:{token('generated=' + p)}"
    if snapshot_test(p):
        return None
    e = ext_of(p)
    if e in MODULE_EXTENSIONS or e in GRAPH_ASSET_EXTENSIONS:
        if TEST_FILE_RE.search(p) and not collects(p):
            return None
        if p in deleted and not TEST_FILE_RE.search(p):
            return f"full:{token('deleted=' + p)}"
        return None
    return f"full:{token('non-module=' + p)}"


def decide_graph(lane, directory, command, roots, changed, is_tp, packages, hits, deleted=frozenset(), strip_full=False):
    reach = roots["reach"]
    candidate = ""
    member = []

    def collects(test_path):
        """Does this lane run that test file? Unknown counts as yes."""
        if not member:
            member.append(lane_members(packages["__root__"], directory, command))
        return member[0] is None or member[0](test_path)

    first_full = None
    narrowed = []
    for p in changed:
        reason = _graph_full_reason(p, roots, is_tp, deleted, collects)
        if reason is not None:
            if not strip_full:
                return reason, None
            if first_full is None:
                first_full = reason
            continue
        narrowed.append(p)
        if is_doc(p):
            continue
        inside = in_reach(p, reach)
        if not inside:
            continue
        if snapshot_test(p):
            if collects(snapshot_test(p)):
                candidate = candidate or "candidate:snapshot"
            continue
        e = ext_of(p)
        if e in MODULE_EXTENSIONS or e in GRAPH_ASSET_EXTENSIONS:
            # Another lane's test file changes only that lane, unless one of
            # this lane's files imports it -- which the reference rule below
            # finds by its import name.
            if TEST_FILE_RE.search(p) and not collects(p):
                continue
            candidate = candidate or "candidate:in-reach"
            continue
    if first_full is not None:
        if hits is None or not narrowed:
            return first_full, None
        changed = narrowed
    # What a computed import() may load: anything in the reach, and, for a
    # file that builds a path into one of the lane's read-only roots (the
    # runtime's *.ui-parity tests load ui/src modules), anything under that
    # root.
    reach_change = any(not is_doc(p) and in_reach(p, reach) for p in changed)
    read_changes = [g for g in roots["read"] if any(not is_doc(p) and matches(p, g) for p in changed)]
    if candidate and hits is None:
        return candidate, None
    if directory not in packages:
        packages[directory] = Package(packages["__root__"], directory)
    pkg = packages[directory]
    ref_pats = set()
    walk_pats = set()
    snaps = []
    for p in changed:
        if is_doc(p):
            # Prose is matched only by its full repository path. Its directory
            # and file names are also the product's own vocabulary (an agent's
            # engram/inbox, a workspace's AGENTS.md or TODO.md), so the looser
            # forms matched tests about the product rather than tests that
            # read this repository's notes -- and turned every docs-only
            # commit into a battery. Checked 2026-10-15: no test walks the
            # repository's prose directories. A root file has no directory to
            # anchor it, so it must be quoted or follow a slash: a comment
            # citing "(TODO.md, 2026-09-03)" is not a read.
            if "/" in p:
                ref_pats.add(p)
            else:
                ref_pats |= {f"/{p}", f'"{p}"', f"'{p}'", f"`{p}`"}
            continue
        ref_pats |= reference_patterns(p, directory)
        walk_pats |= walker_patterns(p, directory)
        t = snapshot_test(p)
        if t and t.startswith(directory.rstrip("/") + "/"):
            snaps.append(t)
    reference = pkg.grep(fixed=sorted(ref_pats))
    walker = pkg.grep(fixed=sorted(walk_pats), files=pkg.walkers) if walk_pats else []
    # Paths a file builds from its own location: a template hole or a named
    # file counts on any change under it, a literal directory only for a file
    # that walks (itself, or through a module it imports, as the refusal
    # guard walks runtime/src through tool-refusal.producers.ts).
    changed_set = set(changed)
    changed_dirs = set()
    for p in changed:
        idx = p.find("/")
        while idx != -1:
            changed_dirs.add(p[:idx])
            idx = p.find("/", idx + 1)
    rooted = []
    for f, (always, walked, walks) in pkg.rooted.items():
        if any(d in changed_set or d in changed_dirs for d in always) or (
            walks and any(d in changed_dirs for d in walked)
        ):
            rooted.append(f)

    def loads_from_changed_read_root(f):
        always, walked, _ = pkg.rooted.get(f, ([], [], False))
        return any(matches(rp, g) or matches(rp + "/x", g) for g in read_changes for rp in (*always, *walked))

    dynamic = [f for f in pkg.dynamic if reach_change or (read_changes and loads_from_changed_read_root(f))]
    if not candidate:
        # A hit that is a test file counts only if this lane runs it; a hit
        # that is a helper counts always, since any test may import it.
        def counts(f):
            return not TEST_FILE_RE.search(f) or collects(f)

        def counts_dynamic(f):
            # Every UI change reaches the runtime lanes' computed imports, so
            # a helper that does one (test/helpers/import-fresh.ts) counts
            # only through a file that imports it by name: a test this lane
            # runs, or another helper. A lane none of whose tests can load it
            # spends no runner on finding that out.
            if TEST_FILE_RE.search(f):
                return collects(f)
            return any(g != f and counts(g) for g in pkg.grep(fixed=sorted(reference_patterns(f, directory))))

        if any(counts(f) for f in reference):
            candidate = "candidate:reference"
        elif any(counts(f) for f in walker):
            candidate = "candidate:walker"
        elif any(counts(f) for f in rooted):
            candidate = "candidate:rooted"
        elif any(counts(f) for f in snaps):
            candidate = "candidate:snapshot"
        elif any(counts_dynamic(f) for f in dynamic):
            candidate = "candidate:dynamic-import"
    if not candidate:
        return (first_full, None) if first_full is not None else ("skip:no-change-in-reach", None)
    detail = None
    if hits is not None:
        detail = {
            "reference": reference,
            "walker": walker,
            "rooted": sorted(rooted),
            "snapshotTests": sorted(set(snaps)),
            "opaqueSupport": pkg.opaque,
            "dynamicImport": dynamic,
        }
    return (first_full or candidate), detail


def cmd_scope(args):
    changed, force, deleted = read_changed(args.changed)
    packages = {"__root__": args.root}
    hits = {} if args.hits_out else None
    strip_full = getattr(args, "strip_full", False)
    out = []
    global_hit = next((p for p in changed if matches_any(p, GLOBAL_TRIGGERS)), None)
    tc_hit = next((p for p in changed if matches_any(p, TYPECHECK_TRIGGERS)), None)
    non_global_changed = [p for p in changed if not matches_any(p, GLOBAL_TRIGGERS)] if (strip_full and global_hit) else changed
    for raw in sys.stdin:
        line = raw.rstrip("\n")
        if not line.strip():
            continue
        fields = (line.split("\t") + ["", "", "", ""])[:4]
        lane, directory, command, spec = fields
        kind, roots = parse_select(spec)
        if force:
            scope = f"full:{token('force-all=' + force)}"
        elif global_hit:
            scope = f"full:{token('global-trigger=' + global_hit)}"
            if strip_full and hits is not None and kind == "graph" and non_global_changed:
                is_tp = resolves_to_test_parallel(args.root, directory, command)
                _, detail = decide_graph(
                    lane, directory, command, roots, non_global_changed, is_tp, packages, hits, deleted, strip_full=True
                )
                if detail is not None:
                    hits[lane] = detail
        elif lane.startswith("tc-") and tc_hit:
            scope = f"full:{token('typecheck-baseline=' + tc_hit)}"
        elif kind is None:
            scope = "full:undeclared"
        elif kind == "bad":
            scope = f"full:{token('bad-select=' + spec)}"
        elif kind == "whole":
            scope = f"full:{roots['reason']}"
        elif kind == "roots":
            scope = decide_roots(lane, roots["reach"], changed)
        else:
            is_tp = resolves_to_test_parallel(args.root, directory, command)
            scope, detail = decide_graph(
                lane, directory, command, roots, changed, is_tp, packages, hits, deleted, strip_full=strip_full
            )
            if detail is not None:
                hits[lane] = detail
        out.append(f"{lane}\t{scope}")
    sys.stdout.write("".join(line + "\n" for line in out))
    if args.hits_out:
        with open(args.hits_out, "w", encoding="utf-8") as fh:
            json.dump(hits, fh, indent=1, sort_keys=True)
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("changed")
    c.add_argument("--root", required=True)
    c.add_argument("--since", required=True)
    s = sub.add_parser("scope")
    s.add_argument("--root", required=True)
    s.add_argument("--changed", required=True)
    s.add_argument("--hits-out")
    s.add_argument(
        "--strip-full",
        action="store_true",
        help="When a graph lane is full, still compute hits for the narrowable paths in one pass.",
    )
    args = ap.parse_args()
    if args.cmd == "changed":
        return cmd_changed(args)
    return cmd_scope(args)


if __name__ == "__main__":
    sys.exit(main())
