#!/usr/bin/env python3
"""Generate the technical reference page "Tools and toolsets".

Usage:

    python3 generate-tools.py <worktree-root>

`<worktree-root>` is a checkout of the repository to read the facts from. The
page is written to `docs/technical/reference/tools.md` inside the
repository this script itself lives in, and nowhere else.

Sources read (all relative to the worktree root):

  runtime/src/agents/tools/registry/catalog.ts          the registry mirror
  runtime/src/agents/tool-catalog.ts                    core tools + profiles
  runtime/src/agents/tools/registry/toolsets.ts         toolsets
  runtime/src/agents/tools/policy/agent-tool-groups.ts  tool group constants
  runtime/src/agents/tools/policy/agent-groups-access.ts role rollups
  runtime/src/agents/tools/policy/agent-groups.ts       group templates
  runtime/src/agents/tools/policy/tool-hard-exclusions.ts
  runtime/src/agents/sandbox/jail-floor.ts              the jail ceiling
  runtime/src/**/*.ts (not *.test.ts)                   registered descriptions
  platform-tests/unit/__snapshots__/toolsets-catalogue.test.ts.snap        cross-check
  platform-tests/unit/__snapshots__/tool-registry-catalogue.test.ts.snap   cross-check
  platform-tests/unit/__snapshots__/tool-registry-advertised-list.test.ts.snap
  platform-tests/unit/__snapshots__/tool-schemas-catalogue.test.ts.snap    cross-check

Every disagreement the script finds is printed to stderr as a report; the page
itself carries only what the sources agree on plus the disagreements the
registry's own comment names.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

# ---------------------------------------------------------------------------
# TypeScript source helpers
# ---------------------------------------------------------------------------


def strip_comments(src: str) -> str:
    """Blank out // and /* */ comments, preserving offsets and line breaks."""
    out: list[str] = []
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        if c in '"\'`':
            quote = c
            out.append(c)
            i += 1
            while i < n:
                if src[i] == "\\":
                    out.append(src[i : i + 2])
                    i += 2
                    continue
                out.append(src[i])
                if src[i] == quote:
                    i += 1
                    break
                i += 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            j = src.find("\n", i)
            j = n if j < 0 else j
            out.append(" " * (j - i))
            i = j
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "*":
            j = src.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out.append(re.sub(r"[^\n]", " ", src[i:j]))
            i = j
            continue
        out.append(c)
        i += 1
    return "".join(out)


def balanced(src: str, start: int, open_ch: str, close_ch: str) -> tuple[str, int]:
    """Return (inner text, index after the closing bracket) for src[start] == open_ch."""
    depth = 0
    i, n = start, len(src)
    while i < n:
        c = src[i]
        if c in '"\'`':
            quote = c
            i += 1
            while i < n:
                if src[i] == "\\":
                    i += 2
                    continue
                if src[i] == quote:
                    i += 1
                    break
                i += 1
            continue
        if c == open_ch:
            depth += 1
        elif c == close_ch:
            depth -= 1
            if depth == 0:
                return src[start + 1 : i], i + 1
        i += 1
    raise ValueError("unbalanced bracket")


STRING_RE = re.compile(r'"((?:[^"\\]|\\.)*)"|\'((?:[^\'\\]|\\.)*)\'|`((?:[^`\\]|\\.)*)`')


def unescape(text: str) -> str:
    return (
        text.replace('\\"', '"')
        .replace("\\'", "'")
        .replace("\\`", "`")
        .replace("\\n", " ")
        .replace("\\t", " ")
        .replace("\\\\", "\\")
    )


def read_string_expr(src: str, start: int) -> tuple[str, int]:
    """Read a (possibly `+`-concatenated) string literal beginning at src[start]."""
    parts: list[str] = []
    i = start
    n = len(src)
    while i < n:
        while i < n and src[i] in " \t\r\n":
            i += 1
        m = STRING_RE.match(src, i)
        if not m:
            break
        parts.append(unescape(next(g for g in m.groups() if g is not None)))
        i = m.end()
        j = i
        while j < n and src[j] in " \t\r\n":
            j += 1
        if j < n and src[j] == "+":
            i = j + 1
            continue
        break
    return "".join(parts), i


def parse_const_arrays(path: Path) -> dict[str, list[tuple[str, str]]]:
    """`export const NAME = [...]` -> [("lit", value) | ("ref", CONST_NAME)]."""
    src = strip_comments(path.read_text(encoding="utf-8"))
    out: dict[str, list[tuple[str, str]]] = {}
    for m in re.finditer(r"export const ([A-Z][A-Z0-9_]*)\s*(?::\s*[^=]+?)?=\s*\[", src):
        body, _ = balanced(src, m.end() - 1, "[", "]")
        items: list[tuple[str, str]] = []
        for tm in re.finditer(r'"([^"]*)"|\.\.\.([A-Z][A-Z0-9_]*)', body):
            if tm.group(1) is not None:
                items.append(("lit", tm.group(1)))
            else:
                items.append(("ref", tm.group(2)))
        out[m.group(1)] = items
    return out


def expand(name: str, tables: dict[str, list[tuple[str, str]]]) -> list[str]:
    """Flatten a constant into tool names, preserving order, dropping duplicates."""
    seen: list[str] = []
    stack = [name]
    visiting: set[str] = set()

    def walk(const: str) -> None:
        if const in visiting:
            return
        visiting.add(const)
        for kind, value in tables.get(const, []):
            if kind == "lit":
                if value not in seen:
                    seen.append(value)
            else:
                walk(value)
        visiting.discard(const)

    walk(stack[0])
    return seen


# ---------------------------------------------------------------------------
# Source parsers
# ---------------------------------------------------------------------------


def parse_registry_mirror(root: Path) -> list[dict[str, str]]:
    """PLAYER_ONE_BUILTIN in registry/catalog.ts: the built-in mirror."""
    path = root / "runtime/src/agents/tools/registry/catalog.ts"
    src = strip_comments(path.read_text(encoding="utf-8"))
    m = re.search(r"const PLAYER_ONE_BUILTIN[^=]*=\s*\[", src)
    if not m:
        raise SystemExit("catalog.ts: PLAYER_ONE_BUILTIN not found")
    body, _ = balanced(src, m.end() - 1, "[", "]")
    entries: list[dict[str, str]] = []
    for om in re.finditer(r"\{", body):
        try:
            obj, _ = balanced(body, om.start(), "{", "}")
        except ValueError:
            continue
        nm = re.search(r'name:\s*"([^"]+)"', obj)
        name = nm.group(1) if nm else None
        if name is None and re.search(r"name:\s*TEAMMATE_SEND_TOOL_NAME\b", obj):
            name = "teammate_send"  # imported constant (policy/teammate-tools.ts)
        dm = re.search(r"description:\s*", obj)
        if not name or not dm:
            continue
        desc, _ = read_string_expr(obj, dm.end())
        entries.append({"name": name, "description": desc})
    # Objects nested inside an entry would double-count; the mirror is flat, so
    # a duplicate name is a parse error rather than data.
    names = [e["name"] for e in entries]
    if len(names) != len(set(names)):
        raise SystemExit("catalog.ts: duplicate names parsed from the mirror")
    return entries


def parse_core_tools(root: Path) -> list[dict]:
    """CORE_TOOL_DEFINITIONS in agents/tool-catalog.ts."""
    path = root / "runtime/src/agents/tool-catalog.ts"
    src = strip_comments(path.read_text(encoding="utf-8"))
    m = re.search(r"const CORE_TOOL_DEFINITIONS[^=]*=\s*\[", src)
    if not m:
        raise SystemExit("tool-catalog.ts: CORE_TOOL_DEFINITIONS not found")
    body, _ = balanced(src, m.end() - 1, "[", "]")
    out: list[dict] = []
    pos = 0
    while True:
        idx = body.find("{", pos)
        if idx < 0:
            break
        obj, end = balanced(body, idx, "{", "}")
        pos = end
        im = re.search(r'id:\s*"([^"]+)"', obj)
        dm = re.search(r"description:\s*", obj)
        sm = re.search(r'sectionId:\s*"([^"]+)"', obj)
        pm = re.search(r"profiles:\s*\[([^\]]*)\]", obj)
        if not (im and dm and sm and pm):
            continue
        desc, _ = read_string_expr(obj, dm.end())
        out.append(
            {
                "id": im.group(1),
                "description": desc,
                "section": sm.group(1),
                "profiles": re.findall(r'"([^"]+)"', pm.group(1)),
            }
        )
    return out


def parse_core_sections(root: Path) -> list[tuple[str, str]]:
    path = root / "runtime/src/agents/tool-catalog.ts"
    src = strip_comments(path.read_text(encoding="utf-8"))
    m = re.search(r"const CORE_TOOL_SECTION_ORDER[^=]*=\s*\[", src)
    body, _ = balanced(src, m.end() - 1, "[", "]")
    return re.findall(r'id:\s*"([^"]+)",\s*label:\s*"([^"]+)"', body)


def parse_toolsets(root: Path, tables: dict) -> list[dict]:
    """TOOLSET_LIST in registry/toolsets.ts."""
    path = root / "runtime/src/agents/tools/registry/toolsets.ts"
    src = strip_comments(path.read_text(encoding="utf-8"))
    m = re.search(r"const TOOLSET_LIST[^=]*=\s*\[", src)
    if not m:
        raise SystemExit("toolsets.ts: TOOLSET_LIST not found")
    body, _ = balanced(src, m.end() - 1, "[", "]")
    out: list[dict] = []
    pos = 0
    while True:
        idx = body.find("{", pos)
        if idx < 0:
            break
        obj, end = balanced(body, idx, "{", "}")
        pos = end
        im = re.search(r'id:\s*"([^"]+)"', obj)
        lm = re.search(r'label:\s*"([^"]+)"', obj)
        dm = re.search(r"description:\s*", obj)
        tm = re.search(r"tools:\s*\[", obj)
        if not (im and lm and dm and tm):
            continue
        desc, _ = read_string_expr(obj, dm.end())
        tools_body, _ = balanced(obj, tm.end() - 1, "[", "]")
        tools: list[str] = []
        for e in re.finditer(r'"([^"]*)"|\.\.\.([A-Z][A-Z0-9_]*)|\b(TEAMMATE_SEND_TOOL_NAME)\b', tools_body):
            if e.group(3):
                if "teammate_send" not in tools:
                    tools.append("teammate_send")  # imported constant (policy/teammate-tools.ts)
            elif e.group(1) is not None:
                if e.group(1) not in tools:
                    tools.append(e.group(1))
            else:
                for t in expand(e.group(2), tables):
                    if t not in tools:
                        tools.append(t)
        out.append({"id": im.group(1), "label": lm.group(1), "description": desc, "tools": tools})
    return out


def parse_groups(root: Path) -> list[dict]:
    """GROUP_DEFINITIONS in policy/agent-groups.ts."""
    path = root / "runtime/src/agents/tools/policy/agent-groups.ts"
    src = strip_comments(path.read_text(encoding="utf-8"))
    m = re.search(r"const GROUP_DEFINITIONS[^=]*=\s*\{", src)
    if not m:
        raise SystemExit("agent-groups.ts: GROUP_DEFINITIONS not found")
    body, _ = balanced(src, m.end() - 1, "{", "}")
    out: list[dict] = []
    pos = 0
    while True:
        km = re.compile(r"([a-z_]+):\s*\{").search(body, pos)
        if not km:
            break
        obj, end = balanced(body, km.end() - 1, "{", "}")
        pos = end
        lm = re.search(r'label:\s*"([^"]+)"', obj)
        dm = re.search(r"description:\s*", obj)
        pm = re.search(r'profile:\s*"([^"]+)"', obj)
        desc = ""
        if dm:
            desc, _ = read_string_expr(obj, dm.end())

        def list_field(field: str) -> list[str] | None:
            ident = re.search(rf"(?<![\w.]){field}:\s*([A-Z][A-Z0-9_]*)\s*,", obj)
            if ident:
                return ["@" + ident.group(1)]
            fm = re.search(rf"(?<![\w.]){field}:\s*\[", obj)
            if not fm:
                return None
            inner, _ = balanced(obj, fm.end() - 1, "[", "]")
            items: list[str] = []
            for e in re.finditer(r'"([^"]*)"|\.\.\.([A-Z][A-Z0-9_]*)|([A-Z][A-Z0-9_]*)', inner):
                if e.group(1) is not None:
                    items.append(e.group(1))
                else:
                    items.append("@" + (e.group(2) or e.group(3)))
            return items

        sandbox_allow = sandbox_deny = None
        sm = re.search(r"sandbox:\s*\{", obj)
        if sm:
            sbody, _ = balanced(obj, sm.end() - 1, "{", "}")
            tm = re.search(r"tools:\s*\{", sbody)
            if tm:
                tbody, _ = balanced(sbody, tm.end() - 1, "{", "}")
                am = re.search(r"allow:\s*\[", tbody)
                if am:
                    inner, _ = balanced(tbody, am.end() - 1, "[", "]")
                    sandbox_allow = [
                        ("@" + e.group(2)) if e.group(2) else e.group(1)
                        for e in re.finditer(r'"([^"]*)"|\.\.\.([A-Z][A-Z0-9_]*)', inner)
                    ]
                dmn = re.search(r"deny:\s*\[", tbody)
                if dmn:
                    inner, _ = balanced(tbody, dmn.end() - 1, "[", "]")
                    sandbox_deny = re.findall(r'"([^"]*)"', inner)
        out.append(
            {
                "id": km.group(1),
                "label": lm.group(1) if lm else km.group(1),
                "description": desc,
                "profile": pm.group(1) if pm else None,
                "allow": list_field("allow"),
                "alsoAllow": list_field("alsoAllow"),
                "deny": list_field("deny"),
                "sandbox_allow": sandbox_allow,
                "sandbox_deny": sandbox_deny,
            }
        )
    return out


def parse_hard_exclusions(root: Path) -> dict[str, str]:
    path = root / "runtime/src/agents/tools/policy/tool-hard-exclusions.ts"
    src = strip_comments(path.read_text(encoding="utf-8"))
    consts = dict(re.findall(r'const ([A-Z_]+)\s*=\s*"([^"]+)"', src))
    out: dict[str, str] = {}
    if "VAULT_MANAGE_TOOL" in consts:
        out[consts["VAULT_MANAGE_TOOL"]] = "every agent"
    if "VAULT_TOOL" in consts:
        out[consts["VAULT_TOOL"]] = "sandboxed and passthrough agents"
    if not out:
        raise SystemExit("tool-hard-exclusions.ts: no excluded names parsed")
    return out


def parse_jail_floor(root: Path) -> list[str]:
    path = root / "runtime/src/agents/sandbox/jail-floor.ts"
    src = strip_comments(path.read_text(encoding="utf-8"))
    m = re.search(r"JAIL_FLOOR[^=]*=\s*new Set\(\s*\[", src)
    if not m:
        raise SystemExit("jail-floor.ts: JAIL_FLOOR not found")
    body, _ = balanced(src, src.index("[", m.end() - 2), "[", "]")
    return re.findall(r'"([^"]+)"', body)


def parse_advertised_defaults(root: Path) -> list[tuple[str, str, list[str]]]:
    """Force-loaded defaults per group from the pinned advertised-list snapshot."""
    path = root / "platform-tests/unit/__snapshots__/tool-registry-advertised-list.test.ts.snap"
    src = path.read_text(encoding="utf-8")
    out: list[tuple[str, str, list[str]]] = []
    for m in re.finditer(r'(?m)^"?([a-z]+) sandbox=(true|false)\n  forceLoaded :: (.*)$', src):
        names = re.findall(r"(?:^|\s)([a-z_][a-z0-9_]*)=", m.group(3))
        out.append((m.group(1), m.group(2), names))
    if not out:
        raise SystemExit("advertised-list snapshot: no groups parsed")
    return out


def parse_snapshot_toolsets(root: Path) -> list[dict]:
    """Toolset ids, labels, descriptions and member order from the pinned snapshot."""
    path = root / "platform-tests/unit/__snapshots__/toolsets-catalogue.test.ts.snap"
    src = path.read_text(encoding="utf-8")
    start = src.index("[", src.index("advertises exactly the pinned toolsets"))
    body, _ = balanced(src, start, "[", "]")
    out: list[dict] = []
    pos = 0
    while True:
        idx = body.find("{", pos)
        if idx < 0:
            break
        obj, end = balanced(body, idx, "{", "}")
        pos = end
        im = re.search(r'"id": "([^"]+)"', obj)
        dm = re.search(r'"description": "', obj)
        tm = re.search(r'"tools": \[', obj)
        if not (im and dm and tm):
            continue
        desc_end = obj.index('",\n', dm.end())
        desc = obj[dm.end() : desc_end].replace('\\"', '"').replace("\\`", "`")
        tools_body, _ = balanced(obj, tm.end() - 1, "[", "]")
        out.append(
            {
                "id": im.group(1),
                "description": desc,
                "tools": re.findall(r'"([^"]+)"', tools_body),
            }
        )
    return out


def parse_snapshot_mirror(root: Path) -> list[str]:
    path = root / "platform-tests/unit/__snapshots__/tool-registry-catalogue.test.ts.snap"
    if not path.exists():
        return []
    src = path.read_text(encoding="utf-8")
    return re.findall(r'"name": "([^"]+)"', src)


def parse_snapshot_schema_names(root: Path) -> list[str]:
    path = root / "platform-tests/unit/__snapshots__/tool-schemas-catalogue.test.ts.snap"
    if not path.exists():
        return []
    src = path.read_text(encoding="utf-8")
    return re.findall(r'(?m)^  "([A-Za-z_][A-Za-z0-9_]*)":', src)


# ---------------------------------------------------------------------------
# Registered descriptions, read from the tool factories
# ---------------------------------------------------------------------------

DESC_SCAN_ROOT = "runtime/src"


NAME_LINE_RE = re.compile(
    r'(?m)^[ \t]*name:\s*(?:"(?P<plain>[a-z_][a-z0-9_]*)"'
    r"|(?P<ident>[A-Za-z_$][A-Za-z0-9_$]*)"
    r'|[^\n?]*\?\s*"(?P<yes>[a-z_][a-z0-9_]*)"\s*:\s*"(?P<no>[a-z_][a-z0-9_]*)")\s*,\s*$'
)

TOOL_NAME_RE = re.compile(r"[a-z_][a-z0-9_]*")
CONST_RE = re.compile(r"(?m)^[ \t]*(?P<export>export\s+)?const\s+(?P<name>[A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=\n]+)?=\s*")
IDENT_VALUE_RE = re.compile(r"(?P<ident>[A-Za-z_$][A-Za-z0-9_$]*)\s*(?:as\s+const\s*)?[;,\n]")
# A description chosen by a condition, each branch one string literal or one
# const: `description: ctx.sandboxed ? A : B,` (`ui_show`). An optional
# chain's `?.` in the condition is not the operator.
TERNARY_DESC_RE = re.compile(
    r"(?P<cond>[^\n?;,]*?)\s*\?(?!\.)\s*"
    r'(?P<yes>"(?:[^"\\]|\\.)*"|[A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*'
    r'(?P<no>"(?:[^"\\]|\\.)*"|[A-Za-z_$][A-Za-z0-9_$]*)\s*[,\n]'
)

# A const's value: ("lit", text) for a string literal (concatenations joined),
# ("ref", NAME) for another const.
ConstValue = tuple[str, str]


def parse_string_consts(src: str) -> dict[str, tuple[ConstValue, bool]]:
    """`const NAME = "..."` and `const NAME = OTHER` -> (value, exported)."""
    out: dict[str, tuple[ConstValue, bool]] = {}
    for m in CONST_RE.finditer(src):
        start = m.end()
        while start < len(src) and src[start] in " \t\r\n":
            start += 1
        if STRING_RE.match(src, start):
            out.setdefault(m.group("name"), (("lit", read_string_expr(src, start)[0]), bool(m.group("export"))))
            continue
        ref = IDENT_VALUE_RE.match(src, start)
        if ref:
            out.setdefault(m.group("name"), (("ref", ref.group("ident")), bool(m.group("export"))))
    return out


class ConstResolver:
    """Resolve an identifier to the string it names: the file's own consts
    first, then a const exported by exactly one scanned module (following
    `const A = B` through either)."""

    def __init__(self, files: dict[str, dict[str, tuple[ConstValue, bool]]]):
        self.files = files
        self.exported: dict[str, list[str]] = {}
        for rel, consts in files.items():
            for name, (_value, exported) in consts.items():
                if exported:
                    self.exported.setdefault(name, []).append(rel)

    def resolve(self, name: str, rel: str, depth: int = 0) -> str | None:
        if depth > 8:
            return None
        local = self.files.get(rel, {})
        if name in local:
            return self._value(local[name][0], rel, depth)
        owners = self.exported.get(name, [])
        values = {self._value(self.files[owner][name][0], owner, depth) for owner in owners}
        values.discard(None)
        return values.pop() if len(values) == 1 else None

    def _value(self, value: ConstValue, rel: str, depth: int) -> str | None:
        kind, text = value
        return text if kind == "lit" else self.resolve(text, rel, depth + 1)


def _rank(path: str) -> int:
    """Prefer the agent tool factories when two modules define the same name."""
    if "/agents/tools/" in path:
        return 0
    if "/agents/" in path:
        return 1
    if "/tools/" in path:
        return 2
    return 3


def scan_registered_descriptions(
    root: Path,
) -> tuple[dict[str, str], dict[str, set[str]], set[str], dict[str, str]]:
    """name -> description, for tool object literals: `name: "x"` or `name: CONST`
    (a const string, in the module or exported by another), then `description:`
    as a string literal, a concatenation of them, a const string, or a condition
    choosing between two of those. Also the names seen registered at all,
    described or not, and the condition each conditional description hangs on."""
    best: dict[str, tuple[int, str, str]] = {}
    conditions: dict[str, str] = {}
    variants: dict[str, set[str]] = {}
    seen: set[str] = set()
    sources: dict[str, str] = {}
    base = root / DESC_SCAN_ROOT
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = [d for d in dirnames if d != "node_modules"]
        for filename in sorted(filenames):
            if not filename.endswith(".ts") or filename.endswith(".d.ts"):
                continue
            if ".test." in filename or filename.endswith("test-harness.ts"):
                continue
            path = Path(dirpath) / filename
            sources[str(path.relative_to(root))] = strip_comments(path.read_text(encoding="utf-8", errors="replace"))
    consts = ConstResolver({rel: parse_string_consts(src) for rel, src in sources.items()})
    for rel, src in sorted(sources.items()):
        for m in NAME_LINE_RE.finditer(src):
            window = src[m.end() : m.end() + 8000]
            nxt = re.search(r"(?m)^[ \t]*name:\s*", window)
            if nxt:
                window = window[: nxt.start()]
            dm = re.search(r"(?m)^[ \t]*description:\s*", window)
            if not dm:
                continue
            if not re.search(r"(?m)^[ \t]*(parameters|execute|inputSchema)\b", window):
                continue
            if m.group("plain") or m.group("ident"):
                name = m.group("plain") or consts.resolve(m.group("ident"), rel)
                if not name or not TOOL_NAME_RE.fullmatch(name):
                    continue
                seen.add(name)
                desc = read_string_expr(window, dm.end())[0]
                if not desc:
                    ref = IDENT_VALUE_RE.match(window, dm.end())
                    desc = (consts.resolve(ref.group("ident"), rel) or "") if ref else ""
                if not desc:
                    # A description chosen by a condition is quoted from its
                    # last branch, the one an agent gets when the condition
                    # does not hold (`ui_show`: the agent that is not sandboxed).
                    ternary = TERNARY_DESC_RE.match(window, dm.end())
                    if ternary:
                        branch = ternary.group("no")
                        desc = (
                            read_string_expr(branch, 0)[0]
                            if branch.startswith('"')
                            else consts.resolve(branch, rel) or ""
                        )
                        if desc:
                            conditions.setdefault(name, ternary.group("cond").strip())
                pairs = [(name, desc)]
            else:
                tail = window[dm.end() :]
                first = re.search(r'\?\s*(?=["\'`])', tail)
                if not first:
                    continue
                yes_desc, after = read_string_expr(tail, first.end())
                second = re.search(r'\s*:\s*(?=["\'`])', tail[after:])
                if not second:
                    continue
                no_desc, _ = read_string_expr(tail, after + second.end())
                pairs = [(m.group("yes"), yes_desc), (m.group("no"), no_desc)]
                seen.update((m.group("yes"), m.group("no")))
            for name, desc in pairs:
                desc = re.sub(r"\s+", " ", desc).strip()
                if not desc:
                    continue
                variants.setdefault(name, set()).add(desc)
                candidate = (_rank(rel), rel, desc)
                if name not in best or candidate[:2] < best[name][:2]:
                    best[name] = candidate
    return {name: value[2] for name, value in best.items()}, variants, seen, conditions


def first_sentence(text: str, cap: int = 240) -> str:
    # A parenthesised "a | b | c" is the parameter's accepted values, not the
    # tool's purpose; the schema is the place to read it.
    text = re.sub(r"\s*\([^()]*\|[^()]*\)", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        return ""
    m = re.search(r"(?<![A-Z])[.?!](?=\s|$)", text)
    if m and m.end() <= cap:
        out = text[: m.end()]
    else:
        out = text
    if len(out) > cap:
        cut = out.rfind(" ", 0, cap)
        out = (out[:cut] if cut > 0 else out[:cap]).rstrip(" ,;:") + "..."
    return out.rstrip()


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------


TOOL_NAME_ALIASES = {"bash": "exec", "apply-patch": "apply_patch"}

COUNT_WORDS = ("No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve")


def count_word(n: int) -> str:
    """A count opening a sentence: a word up to twelve, digits after."""
    return COUNT_WORDS[n] if 0 <= n < len(COUNT_WORDS) else str(n)


def normalize_tool_name(name: str) -> str:
    """normalizeToolName from runtime/src/agents/tool-policy-shared.ts."""
    normalized = name.strip().lower()
    unprefixed = normalized[3:] if normalized.startswith("oc_") else normalized
    return TOOL_NAME_ALIASES.get(unprefixed, unprefixed)


def sanitise(text: str) -> str:
    """House style for quoted strings: no em-dash, no double hyphen."""
    text = text.replace("—", ",").replace("–", ",")
    text = re.sub(r"\s+--\s+", ", ", text)
    text = re.sub(r"(?<![`\w./_-])[Gg]ateway(?![\w./_-])", "runtime", text)
    text = re.sub(r"\s*,\s*,", ",", text)
    return re.sub(r"\s+([,.;:])", r"\1", text)


def cell(text: str) -> str:
    return re.sub(r"\s+", " ", sanitise(text)).replace("|", "\\|").strip()


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    root = Path(sys.argv[1]).resolve()
    if not (root / "runtime/src/agents/tools/registry/catalog.ts").exists():
        print(f"not a worktree root: {root}", file=sys.stderr)
        return 2

    report: list[str] = []

    commit = "unknown"
    try:
        commit = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "--short=9", "HEAD"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
    except Exception:  # pragma: no cover - a detached copy still generates
        pass

    policy_dir = root / "runtime/src/agents/tools/policy"
    tables = parse_const_arrays(policy_dir / "agent-tool-groups.ts")
    tables.update(parse_const_arrays(policy_dir / "agent-groups-access.ts"))

    mirror = parse_registry_mirror(root)
    mirror_names = [e["name"] for e in mirror]
    mirror_desc = {e["name"]: e["description"] for e in mirror}
    core = parse_core_tools(root)
    core_by_id = {t["id"]: t for t in core}
    sections = dict(parse_core_sections(root))
    toolsets = parse_toolsets(root, tables)
    groups = parse_groups(root)
    hard_excluded = parse_hard_exclusions(root)
    jail_floor = parse_jail_floor(root)
    advertised = parse_advertised_defaults(root)

    # --- cross-checks against the pinned snapshots -------------------------
    snap_mirror = parse_snapshot_mirror(root)
    if snap_mirror and sorted(snap_mirror) != sorted(mirror_names):
        report.append(
            "MISMATCH registry mirror vs tool-registry-catalogue snapshot: "
            f"{sorted(set(mirror_names) ^ set(snap_mirror))}"
        )
    snap_sets = {t["id"]: t for t in parse_snapshot_toolsets(root)}
    for ts in toolsets:
        snap = snap_sets.get(ts["id"])
        if snap is None:
            report.append(f"MISMATCH toolset {ts['id']} absent from the toolsets snapshot")
            continue
        if snap["tools"] != ts["tools"]:
            report.append(
                f"MISMATCH toolset {ts['id']} members: parsed {ts['tools']} snapshot {snap['tools']}"
            )
        if snap["description"] != ts["description"]:
            report.append(f"MISMATCH toolset {ts['id']} description differs from the snapshot")
    for extra in sorted(set(snap_sets) - {t["id"] for t in toolsets}):
        report.append(f"MISMATCH toolset {extra} in the snapshot but not parsed")
    schema_names = parse_snapshot_schema_names(root)

    # --- the tool universe --------------------------------------------------
    known = set(mirror_names) | set(core_by_id)

    def canonical(name: str) -> str:
        if name in known:
            return name
        if name.startswith("oc_") and name[3:] in known:
            return name[3:]
        if "oc_" + name in known:
            return "oc_" + name
        return name

    # A core id whose registered spelling carries the oc_ prefix resolves to
    # the registered spelling, which is the name the model is shown.
    oc_alias: dict[str, str] = {}
    for name in mirror_names:
        if name.startswith("oc_") and name[3:] in core_by_id:
            oc_alias[name[3:]] = name
    alias_to_registered: dict[str, str] = dict(oc_alias)
    alias_to_registered.update(TOOL_NAME_ALIASES)

    def advertised_name(name: str) -> str:
        name = canonical(name)
        return alias_to_registered.get(name, name)

    universe: dict[str, dict] = {}

    def touch(name: str) -> dict:
        key = advertised_name(name)
        return universe.setdefault(
            key,
            {
                "name": key,
                "toolsets": [],
                "groups": set(),
                "constants": [],
            },
        )

    for name in mirror_names:
        touch(name)
    for tool in core:
        touch(tool["id"])
    for const, items in tables.items():
        for tool in expand(const, tables):
            touch(tool)["constants"].append(const)
    for ts in toolsets:
        for tool in ts["tools"]:
            touch(tool)["toolsets"].append(ts["id"])
    for name in jail_floor:
        touch(name)
    for name in hard_excluded:
        touch(name)

    # --- group surfaces -----------------------------------------------------
    def resolve_list(items: list[str] | None) -> list[str]:
        out: list[str] = []
        for item in items or []:
            if item.startswith("@"):
                out.extend(expand(item[1:], tables))
            else:
                out.append(item)
        return out

    core_for_profile = {
        p: [t["id"] for t in core if p in t["profiles"]] for p in ("minimal", "coding", "messaging")
    }
    core_for_profile["full"] = [t["id"] for t in core]

    group_surface: dict[str, set[str]] = {}
    group_rows: list[dict] = []
    for g in groups:
        allow = resolve_list(g["allow"])
        also = resolve_list(g["alsoAllow"])
        deny = set(resolve_list(g["deny"]))
        if "*" in deny:
            surface: set[str] = set()
        elif allow:
            surface = {advertised_name(t) for t in allow if t not in deny}
        else:
            surface = {advertised_name(t) for t in also if t not in deny}
            if g["profile"]:
                surface |= {
                    advertised_name(t)
                    for t in core_for_profile.get(g["profile"], [])
                    if t not in deny
                }
        group_surface[g["id"]] = surface
        for tool in surface:
            touch(tool)["groups"].add(g["id"])
        g["_surface_size"] = len(surface)
        g["_deny"] = sorted(deny)
        group_rows.append(g)

    sandbox_surface = set()
    for g in groups:
        if g["sandbox_allow"]:
            sdeny = set(g["sandbox_deny"] or [])
            sandbox_surface |= {
                advertised_name(t) for t in resolve_list(g["sandbox_allow"]) if t not in sdeny
            }
    for tool in sandbox_surface:
        touch(tool)["groups"].add("sandbox")

    if sandbox_surface != {advertised_name(n) for n in jail_floor}:
        report.append(
            "MISMATCH sandbox group allowlist vs JAIL_FLOOR: "
            f"{sorted(sandbox_surface ^ {advertised_name(n) for n in jail_floor})}"
        )

    # --- descriptions -------------------------------------------------------
    registered, variants, seen_registered, conditions = scan_registered_descriptions(root)
    for name, entry in universe.items():
        if name in mirror_desc:
            entry["description"] = mirror_desc[name]
            entry["desc_source"] = "registry"
        elif name in core_by_id:
            entry["description"] = core_by_id[name]["description"]
            entry["desc_source"] = "core"
        elif name in registered:
            entry["description"] = registered[name]
            entry["desc_source"] = "factory"
        else:
            entry["description"] = ""
            entry["desc_source"] = "none"
        entry["core"] = name in mirror_desc or name in core_by_id

    force_default = {t for _, _, names in advertised for t in map(advertised_name, names)}
    for name, entry in universe.items():
        entry["tier"] = "core" if entry["core"] else "deferred"
        entry["force_default"] = name in force_default

    # --- the registry versus the core catalogue -----------------------------
    # normalizeToolName, as runtime/src/agents/tool-policy-shared.ts writes it.
    mirror_by_norm = {normalize_tool_name(n): n for n in mirror_names}
    only_mirror = [n for n in mirror_names if normalize_tool_name(n) not in core_by_id]
    only_core = [t["id"] for t in core if t["id"] not in mirror_by_norm]
    shared = [t["id"] for t in core if t["id"] in mirror_by_norm]
    same_desc = [t for t in shared if mirror_desc[mirror_by_norm[t]] == core_by_id[t]["description"]]
    renamed = [f"{mirror_by_norm[t]} -> {t}" for t in shared if mirror_by_norm[t] != t]
    report.append(f"registry mirror: {len(mirror_names)} tools")
    report.append(f"core catalogue: {len(core)} tools")
    report.append(f"only in the mirror: {only_mirror}")
    report.append(f"only in the core catalogue: {only_core}")
    report.append(f"shared: {len(shared)}; identical descriptions: {same_desc}")
    report.append(f"registered under an oc_ prefix: {renamed}")
    report.append(f"toolsets: {len(toolsets)}; groups: {len(groups)}")
    report.append(f"tools in the page: {len(universe)}")
    report.append(f"jail floor: {len(jail_floor)}; hard-excluded: {sorted(hard_excluded)}")
    report.append(f"schema objects pinned by tool-schemas-catalogue: {len(schema_names)}")
    missing = sorted(n for n, e in universe.items() if not e["description"])
    report.append(f"no description found ({len(missing)}): {missing}")
    # Only a name no scanned module registers is called unregistered; a name
    # registered with a description the scan cannot read is reported and left
    # out of that sentence (#830).
    unread = [n for n in missing if n in seen_registered]
    missing = [n for n in missing if n not in seen_registered]
    if unread:
        report.append(f"registered, but the description could not be read ({len(unread)}): {unread}")
    conflicting = sorted(n for n in universe if len(variants.get(n, ())) > 1)
    report.append(f"more than one registered description ({len(conflicting)}): {conflicting}")

    # --- render -------------------------------------------------------------
    group_ids = [g["id"] for g in groups] + ["sandbox"]
    lines: list[str] = []
    add = lines.append

    add("# Tools and toolsets")
    add("")
    add(
        "Every tool the runtime can give an agent, the toolsets and groups that carry it, and the "
        "agents that can never see it. For how a tool is defined and how the final set for one "
        "agent on one turn is decided, read "
        "[Tools and tool policy](../runtime/tools.md); this page is the lookup table that page "
        "points at."
    )
    add("")
    add(
        f"Generated by `generate-tools.py` from commit `{commit}`. The sources are "
        "`runtime/src/agents/tools/registry/catalog.ts` (the registry), "
        "`runtime/src/agents/tool-catalog.ts` (core tools and profiles), "
        "`runtime/src/agents/tools/registry/toolsets.ts`, "
        "`runtime/src/agents/tools/policy/agent-tool-groups.ts`, "
        "`agent-groups-access.ts`, `agent-groups.ts` and `tool-hard-exclusions.ts` in the same "
        "directory, `runtime/src/agents/sandbox/jail-floor.ts`, and the pinned snapshots under "
        "`platform-tests/unit/__snapshots__/`. Descriptions are quoted from the code, with the old "
        "gateway wording normalised to runtime, because those strings are what an agent reads."
    )
    add("")

    add("## How to read the tool table")
    add("")
    add("| Column | Meaning |")
    add("|---|---|")
    add(
        "| Tool | The name the model is shown. Where the core catalogue knows the same tool "
        "under a shorter id, the id is given beneath the name. |"
    )
    add(
        "| Purpose | The first sentence of the tool's own description. The registry wins where "
        "the registry and the core catalogue disagree. |"
    )
    add(
        "| Kind | `core` for a runtime built-in, whose schema rides on the model's native tools "
        "field and which a profile can grant; `deferred` for a registered tool, which needs a "
        "policy that names it and a visibility tier or `tools_load` to attach it. |"
    )
    add("| Toolsets | The toolset ids that promote it as a unit. |")
    add(
        "| Groups | The groups whose resolved surface contains it. `sandbox` is not a group: "
        "it is the jail floor, which bounds a sandboxed agent whatever its group says. |"
    )
    add(
        "| Limits | `hard-excluded` names a tool no policy can grant, with the agents it is "
        "excluded for. `floor` marks a tool a jailed agent keeps. |"
    )
    add("")
    add(
        "Three names are guaranteed for every ordinary agent whatever its policy says: "
        "`tools_load`, `operator_notify` and `teammate` (the last only when an exclusive "
        "`allow` does not omit it). Sandboxed, `engram` and `passthrough` agents get no such "
        "floor."
    )
    add("")
    # A description a condition chooses is quoted from the branch for when the
    # condition is false; the page says which condition, tool by tool.
    conditional = sorted(
        n for n, e in universe.items() if e["desc_source"] == "factory" and n in conditions
    )
    add(
        "Descriptions are the tool's own first sentence, trimmed. A parenthesised list of "
        "accepted values is dropped, because that belongs to the parameter and not to the "
        "purpose, and a dash is punctuated to house style. Nothing else is reworded."
        + "".join(
            f" `{n}`'s description depends on `{conditions[n]}`; the sentence quoted is the one "
            "for when it is false."
            for n in conditional
        )
    )
    add("")

    add("## Tools")
    add("")
    add(f"{len(universe)} tools.")
    add("")
    add("| Tool | Purpose | Kind | Toolsets | Groups | Limits |")
    add("|---|---|---|---|---|---|")
    for name in sorted(universe):
        e = universe[name]
        label = f"`{name}`"
        core_id = next((k for k, v in oc_alias.items() if v == name), None)
        if core_id:
            label += f"<br>core id `{core_id}`"
        limits = []
        if name in hard_excluded:
            limits.append(f"hard-excluded ({hard_excluded[name]})")
        if advertised_name(name) in {advertised_name(n) for n in jail_floor}:
            limits.append("floor")
        add(
            "| {tool} | {purpose} | {kind} | {sets} | {groups} | {limits} |".format(
                tool=label,
                purpose=cell(first_sentence(e["description"])) or "-",
                kind=e["tier"],
                sets=", ".join(f"`{t}`" for t in sorted(set(e["toolsets"]))) or "-",
                groups=", ".join(sorted(e["groups"])) or "-",
                limits=", ".join(limits) or "-",
            )
        )
    add("")
    if missing:
        add(
            "No description is recorded for "
            + ", ".join(f"`{n}`" for n in missing)
            + ": no build registers that name today, and it survives in a policy list so that an "
            "older build registering it would still be allowed."
        )
        add("")
    if unread:
        add(
            "The description of "
            + ", ".join(f"`{n}`" for n in unread)
            + " is not quoted: the tool is registered, but in a form this page's generator cannot "
            "read. Its source is the reference."
        )
        add("")
    if only_mirror:
        one = len(only_mirror) == 1
        add(
            f"{count_word(len(only_mirror))} native {'tool is' if one else 'tools are'} absent from the "
            "core catalogue and so cannot be granted by a profile at all: "
            + ", ".join(f"`{n}`" for n in sorted(only_mirror))
            + (". A policy has to name it." if one else ". A policy has to name them.")
        )
        add("")

    add("## Toolsets")
    add("")
    add(
        f"{len(toolsets)} toolsets. A toolset grants nothing on its own: `tools_load` expands the "
        "id and then clamps the result to the agent's allowlist, reporting the rest as "
        "unavailable."
    )
    add("")
    add("| Toolset | Purpose | Members |")
    add("|---|---|---|")
    for ts in sorted(toolsets, key=lambda t: t["id"]):
        add(
            "| `{id}`<br>{label} | {desc} | {n} |".format(
                id=ts["id"],
                label=cell(ts["label"]),
                desc=cell(first_sentence(ts["description"], cap=300)),
                n=len(ts["tools"]),
            )
        )
    add("")

    add("## Groups")
    add("")
    add(
        "A group is the template an operator picks for an agent. It resolves to a `profile`, an "
        "`allow` or `alsoAllow` list and a `deny` list, and per-agent overrides are applied on "
        "top."
    )
    add("")
    add("| Group | Grants | Tools |")
    add("|---|---|---|")
    for g in sorted(group_rows, key=lambda row: row["id"]):
        grant = []
        if g["profile"]:
            grant.append(f"the `{g['profile']}` profile")
        if g["allow"] is not None:
            grant.append("an exclusive `allow` list")
        elif g["alsoAllow"]:
            grant.append("an `alsoAllow` list")
        if g["sandbox_allow"]:
            grant.append("a separate sandbox allowlist")
        sentence = ("Resolves to " + " plus ".join(grant) + ".") if grant else ""
        if g["_deny"]:
            names = ", ".join(f"`{d}`" for d in g["_deny"])
            sentence += f" Denies {names}."
        label = f"`{g['id']}`<br>{cell(g['label'])}"
        add(
            "| {label} | {desc} {grant} | {n} |".format(
                label=label,
                desc=cell(g["description"]),
                grant=sentence.strip(),
                n=g["_surface_size"] or "none",
            )
        )
    add("")
    add(
        "The Tools column counts the names the group's own template resolves to, before any "
        "per-agent override, any dynamic tool and the guaranteed floor. `sandbox` in the tool "
        "table above is the jail ceiling rather than a group: it is `SANDBOX_BUILTINS` in "
        "`runtime/src/agents/tools/policy/agent-groups-access.ts`, mirrored for the invoke gate "
        "in `runtime/src/agents/sandbox/jail-floor.ts`, and a jailed agent cannot reach a name "
        "outside it whatever its config says. Custom tools reach a jailed agent only under the "
        "`sandbox_` prefix."
    )
    add("")

    add("## Profiles")
    add("")
    add(
        "A profile grants core tools only, so a policy that names a profile and nothing else "
        "yields no registered tools at all."
    )
    add("")
    add("| Profile | Core tools granted |")
    add("|---|---|")
    for profile in ("minimal", "coding", "messaging", "full"):
        names = core_for_profile[profile]
        granted = ", ".join(f"`{advertised_name(n)}`" for n in sorted(names))
        if profile == "full":
            granted = f"all {len(names)}: " + granted
        add(f"| `{profile}` | {granted} |")
    add("")

    add("## What each group gets on every turn")
    add("")
    add(
        "The rest of an agent's allowed surface is deferred: it is found with `tools_search` and "
        "attached with `tools_load`. These lists are pinned by "
        "`platform-tests/unit/__snapshots__/tool-registry-advertised-list.test.ts.snap`."
    )
    add("")
    add("| Group | Force-loaded by default |")
    add("|---|---|")
    for gid, is_sandbox, names in sorted(advertised, key=lambda row: (row[0], row[1])):
        label = f"`{gid}`" + (", sandboxed" if is_sandbox == "true" else "")
        add(f"| {label} | {', '.join(f'`{n}`' for n in names) or 'none'} |")
    add("")

    add("## Core sections")
    add("")
    add(
        "The `agent.tools.catalogue` RPC groups core tools into sections, which is the ordering "
        "the Tools tab shows."
    )
    add("")
    add("| Section | Core tools |")
    add("|---|---|")
    for sid, label in parse_core_sections(root):
        names = [t["id"] for t in core if t["section"] == sid]
        if not names:
            continue
        add(f"| {label} (`{sid}`) | {', '.join(f'`{advertised_name(n)}`' for n in names)} |")
    add("")
    del sections

    add("## Two tables, one surface")
    add("")
    add(
        "The registry's built-in mirror and the core catalogue are separate hand-kept tables and "
        "they disagree. The registry is the authority for what an agent is told, because its "
        "strings are what `tools_search` and `agent.tools.catalogue` return; the core catalogue "
        "is the authority for which profile grants a tool. "
        f"The mirror holds {len(mirror_names)} tools, the core catalogue {len(core)}, "
        f"{len(shared)} are shared, and {len(same_desc)} of the shared descriptions are identical "
        f"(`{'`, `'.join(same_desc)}`). "
        "`runtime/src/agents/tools/registry/mirror-vs-catalog.test.ts` pins the difference so a "
        "drift between the two fails rather than reaching an agent."
    )
    add("")
    add("| Disagreement | Names |")
    add("|---|---|")
    add(f"| Only in the registry mirror | {', '.join(f'`{n}`' for n in sorted(only_mirror))} |")
    add(f"| Only in the core catalogue | {', '.join(f'`{n}`' for n in sorted(only_core))} |")
    add(
        "| Registered under an `oc_` prefix | "
        + ", ".join(f"`{p}`" for p in sorted(renamed))
        + " |"
    )
    add("")

    add("## Related")
    add("")
    add("- [Tools and tool policy](../runtime/tools.md)")
    add("- [Skills mechanism](../runtime/skills.md)")
    add("- [Prompt assembly and instruction scopes](../runtime/prompt-assembly.md)")
    add("- [Plugin SDK and extensions](../runtime/plugins-and-extensions.md)")
    add("- [Agents and Forge](../subsystems/agents.md)")
    add("- [Sandboxed agents](../subsystems/sandbox.md)")
    add("- [Vault](../subsystems/vault.md)")
    add("- [Runtime RPC methods](rpc-methods.md)")
    add("")

    out_path = (
        Path(__file__).resolve().parent.parent.parent
        / "docs/technical/reference/tools.md"
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(lines))

    print(f"wrote {out_path}", file=sys.stderr)
    for line in report:
        print(line, file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
