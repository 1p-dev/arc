#!/usr/bin/env python3
"""Generate the Runtime RPC methods reference page.

One argument: the root of the worktree to read from. Everything is read from
that tree; the only file written is the page itself, at
<repo>/docs/technical/reference/rpc-methods.md, where <repo> is
derived from this script's own location.

Sources, all in the worktree given:
  runtime/src/gateway/server-methods.ts             the core handler map
  runtime/src/gateway/server-methods/*.ts           the handler groups
  runtime/src/gateway/server-methods-list.ts        BASE_METHODS, withheld set
  runtime/src/gateway/server-methods-list.test.ts   the pinned advertised list
  runtime/src/gateway/method-scopes.ts              scope of every method
  runtime/src/gateway/role-policy.ts                the role gate
  runtime/src/gateway/player-one-registrations/registration-order.json
                                                     the platform registrations
  scripts/docs/rpc-methods-notes.json                hand-written text the code
                                                     comments do not carry: some
                                                     descriptions, a note under
                                                     a family, the events table

Run it as `python3 scripts/docs/generate-rpc-methods.py <worktree>`. With
`--check` it writes nothing and exits 1 when the page differs from what the
generator renders (ignoring only the commit hash stamp), so missing/stale
methods, scope changes, or hand-edited text that regenerating would drop are
all caught.

The script refuses to write the page if any of its cross-checks fail, so a
parse that has drifted from the code cannot produce a plausible-looking page.
"""

from __future__ import annotations

import difflib
import json
import os
import re
import sys
from collections import Counter

# --------------------------------------------------------------------------
# TypeScript source reading
# --------------------------------------------------------------------------


def read(path: str) -> str:
    with open(path, encoding="utf8") as handle:
        return handle.read()


def object_literal(source: str, brace: int) -> tuple[str, int]:
    """Body of the object literal whose opening brace is at `brace`."""
    i = brace + 1
    depth = 1
    n = len(source)
    while i < n and depth > 0:
        two = source[i : i + 2]
        if two == "//":
            j = source.find("\n", i)
            i = j if j >= 0 else n
            continue
        if two == "/*":
            j = source.find("*/", i)
            i = (j + 2) if j >= 0 else n
            continue
        ch = source[i]
        if ch in "\"'`":
            i += 1
            while i < n:
                if source[i] == "\\":
                    i += 2
                    continue
                if source[i] == ch:
                    i += 1
                    break
                i += 1
            continue
        if ch in "{([":
            depth += 1
        elif ch in "})]":
            depth -= 1
        i += 1
    return source[brace + 1 : i - 1], i


def top_level_keys(body: str) -> list[tuple[str, int]]:
    """Keys at depth zero of an object literal body, with their offsets."""
    keys: list[tuple[str, int]] = []
    i = 0
    n = len(body)
    depth = 0
    while i < n:
        two = body[i : i + 2]
        if two == "//":
            j = body.find("\n", i)
            i = j if j >= 0 else n
            continue
        if two == "/*":
            j = body.find("*/", i)
            i = (j + 2) if j >= 0 else n
            continue
        ch = body[i]
        if ch in "\"'`":
            start = i
            i += 1
            while i < n:
                if body[i] == "\\":
                    i += 2
                    continue
                if body[i] == ch:
                    i += 1
                    break
                i += 1
            if depth == 0 and ch == '"' and re.match(r"\s*:", body[i:]):
                keys.append((body[start + 1 : i - 1], start))
            continue
        if ch in "{([":
            depth += 1
            i += 1
            continue
        if ch in "})]":
            depth -= 1
            i += 1
            continue
        if depth == 0 and (ch.isalpha() or ch in "_$"):
            word = re.match(r"[A-Za-z_$][\w$]*", body[i:]).group(0)
            j = i + len(word)
            if re.match(r"\s*:", body[j:]):
                keys.append((word, i))
            i = j
            continue
        i += 1
    return keys


def string_list(source: str, pattern: str) -> list[str]:
    match = re.search(pattern, source, re.S)
    if not match:
        raise SystemExit(f"parse failed: {pattern}")
    # A comment between entries may quote a phrase; it is not a method name.
    body = re.sub(r"(?m)^\s*//.*$", "", match.group(1))
    body = re.sub(r"(?m),\s*//.*$", ",", body)
    return re.findall(r'"([^"]+)"', body)


# --------------------------------------------------------------------------
# Descriptions taken from comments
# --------------------------------------------------------------------------

BANNED_IN_DESCRIPTION = re.compile(
    # Internal references and migration bookkeeping.
    r"plugin-migration|chunk \d|planning/|engram/|\.local/|#\d+|RC-[A-Z]|TODO|FIXME"
    r"|verbatim|WRITE_SCOPE|READ_SCOPE|ADMIN_SCOPE|ratchet|least-privilege"
    r"|Phase \d|Plan \d|slice \d"
    # Names the documentation does not use in prose.
    r"|\bgateway\b|openclaw|\binstance\b"
    # Provider names, which a reference row never needs.
    r"|anthropic|claude|openai|ollama|grok|gemini|mistral|openrouter|deepseek"
    # Patterns the documentation style forbids.
    r"|delve|foster|underscore|pivotal|showcase|landscape|robust|leverage|synergy"
    r"|holistic|granular|importantly",
    re.I,
)


def comment_above(source: str, index: int) -> str:
    """The comment block immediately above the line containing `index`."""
    line_start = source.rfind("\n", 0, index) + 1
    before = source[:line_start].rstrip("\n")
    lines = before.split("\n")
    if not lines:
        return ""
    if lines[-1].strip().endswith("*/"):
        j = len(lines) - 1
        while j >= 0 and "/*" not in lines[j]:
            j -= 1
        if j < 0:
            return ""
        block = lines[j:]
        text = " ".join(
            re.sub(r"^\s*(/\*\*?|\*/|\*)\s?", "", line).replace("*/", "").strip()
            for line in block
        )
        return text.strip()
    out: list[str] = []
    i = len(lines) - 1
    while i >= 0 and lines[i].strip().startswith("//"):
        out.append(lines[i].strip()[2:].strip())
        i -= 1
    return " ".join(reversed(out)).strip()


def clean_description(raw: str) -> str:
    if not raw:
        return ""
    text = re.sub(r"\s+", " ", raw).strip()
    # House style: no em-dash and no double hyphen in prose the checker reads.
    text = text.replace("\u2014", ",").replace("\u2013", ",")
    # A comment wrapped mid-word rejoins: "browser- captured" is "browser-captured".
    text = re.sub(r"(\w)- (\w)", r"\1-\2", text)
    # Section banners are written as `--- Name ---`, so strip the rules before
    # cutting at a separator, or the whole comment is thrown away.
    text = text.strip(" -")
    # A sentence ends at a full stop followed by a capital, so "e.g." and
    # "incl." do not cut a description in half.
    sentence = re.split(r"(?<=[.!?])\s+(?=[A-Z])", text)[0].strip()
    for separator in ("---", "--", "—", "–", ":-"):
        cut = sentence.find(separator)
        if cut >= 0:
            sentence = sentence[:cut]
    # Truncation can leave a bracket open; cut back to the last balanced point.
    while sentence.count("(") > sentence.count(")"):
        sentence = sentence[: sentence.rfind("(")]
    sentence = sentence.strip(" .;,-:")
    if len(sentence) < 12 or len(sentence) > 180:
        return ""
    if len(sentence.split()) < 2:
        return ""
    if not sentence[0].isupper() or sentence.isupper():
        return ""
    if BANNED_IN_DESCRIPTION.search(sentence):
        return ""
    if not sentence.endswith("."):
        sentence += "."
    return sentence.replace("|", r"\|").replace("<", "&lt;").replace(">", "&gt;")


# --------------------------------------------------------------------------
# The census
# --------------------------------------------------------------------------

REGISTRATION_CALLS = [
    re.compile(r'(?:api\.)?registerGatewayMethod\(\s*(?:api,\s*)?"([^"]+)"'),
    re.compile(r'registerRuntimeMethod\(\s*api,\s*"([^"]+)"'),
    re.compile(r'\bregister\(\s*"([^"]+)"'),
    re.compile(r'handlers\.set\(\s*"([^"]+)"'),
    # Mutation pairs registered from a tuple list, e.g. project.skills.copy.
    re.compile(r'\[\s*"([A-Za-z][\w.\-]*\.[\w.\-]+)"\s*,\s*\w'),
    # A handler map keyed by a dotted string, wherever it is nested: the a2a
    # and permission-request groups are written this way.
    re.compile(r'(?m)^\s*"([A-Za-z][\w]*(?:\.[\w\-]+)+)"\s*:'),
]

METHOD_NAME = re.compile(r"[A-Za-z][\w]*(?:\.[\w\-]+)+")

# `register(NAME,` and `registerGatewayMethod(api, NAME,` where NAME is a constant.
REGISTRATION_BY_NAME = re.compile(
    r"(?:registerGatewayMethod\(\s*(?:api,\s*)?|registerRuntimeMethod\(\s*api,\s*|\bregister\(\s*)"
    r"([A-Z][A-Z0-9_]*(?:\.[A-Za-z_]\w*)?)\s*,"
)

# A handler map keyed `[NAME]:` or `[GROUP.member]:`, `M` being a local alias.
COMPUTED_KEY = re.compile(r"\[\s*([A-Za-z_][\w]*(?:\.[A-Za-z_]\w*)?)\s*\]\s*:")


# Files keyed by method names that register nothing: the method registry's project-scope declarations and the
# platform-caller read policy table. Both match the dotted-key pattern and sit under `gateway/`, which `preferred`
# walks first, so they would take the source column and handler comment from the module that registers the handler.
NOT_REGISTRARS = {"method-project-scope-declarations.ts", "platform-caller.ts"}


def source_files(root: str):
    base = os.path.join(root, "runtime", "src")
    for directory, _dirs, files in os.walk(base):
        if "node_modules" in directory:
            continue
        for name in sorted(files):
            if name.endswith(".ts") and ".test." not in name and name not in NOT_REGISTRARS:
                yield os.path.join(directory, name), os.path.relpath(os.path.join(directory, name), base)


def method_constants(root: str) -> dict[str, str]:
    """Name -> method for `const NAME = "a.b"` and `const GROUP = { key: "a.b" }`.

    A handler map is often keyed through a constant declared in another file
    (`SHARES_RPC_METHODS.create`), so the constants are read across the tree.
    """
    found: dict[str, str] = {}
    for path, _rel in source_files(root):
        source = read(path)
        for name, value in re.findall(r'const\s+([A-Z][A-Z0-9_]*)\s*=\s*"(' + METHOD_NAME.pattern + r')"', source):
            found[name] = value
        for match in re.finditer(r"const\s+([A-Z][A-Z0-9_]*)\s*=\s*\{", source):
            body, _ = object_literal(source, match.end() - 1)
            for key, value in re.findall(r'([A-Za-z_]\w*)\s*:\s*"(' + METHOD_NAME.pattern + r')"', body):
                found[f"{match.group(1)}.{key}"] = value
    return found


def scan_registration_sites(root: str) -> dict[str, list[tuple[str, str]]]:
    """method -> [(source path, description)] for every registration call."""
    found: dict[str, list[tuple[str, str]]] = {}
    constants = method_constants(root)
    for path, rel in source_files(root):
        source = read(path)
        # A local alias, `const M = SHARES_RPC_METHODS;`, stands for the group.
        aliases = dict(re.findall(r"const\s+([A-Za-z_]\w*)\s*=\s*([A-Z][A-Z0-9_]*)\s*;", source))

        def resolve(reference: str) -> str | None:
            head, _, tail = reference.partition(".")
            head = aliases.get(head, head)
            return constants.get(f"{head}.{tail}" if tail else head)

        def add(method: str | None, index: int) -> None:
            if method:
                entry = (rel, clean_description(comment_above(source, index)))
                found.setdefault(method, []).append(entry)

        for pattern in REGISTRATION_CALLS:
            for match in pattern.finditer(source):
                add(match.group(1), match.start())
        for pattern in (REGISTRATION_BY_NAME, COMPUTED_KEY):
            for match in pattern.finditer(source):
                add(resolve(match.group(1)), match.start())
    return found


def preferred(entries: list[tuple[str, str]]) -> tuple[str, str]:
    """The site that most likely owns the handler: the gateway's, then a subsystem's rpc module, then any.

    A table keyed by method names that registers nothing (the Arc apps allow-list,
    `apps/app-methods.ts`) matches the dotted-key pattern too, and walks before
    the subsystem that does register the method (`journal/rpc.ts`).
    """
    for entry in entries:
        if entry[0].startswith("gateway/"):
            return entry
    for entry in entries:
        if os.path.basename(entry[0]).endswith("rpc.ts"):
            return entry
    return entries[0]


def collect(root: str) -> dict:
    gateway = os.path.join(root, "runtime", "src", "gateway")
    src_root = os.path.join(root, "runtime", "src")
    problems: list[str] = []

    methods_ts = read(os.path.join(gateway, "server-methods.ts"))
    list_ts = read(os.path.join(gateway, "server-methods-list.ts"))
    list_test_ts = read(os.path.join(gateway, "server-methods-list.test.ts"))
    scopes_ts = read(os.path.join(gateway, "method-scopes.ts"))

    imports: dict[str, str] = {}
    for match in re.finditer(r'import\s*\{([^}]*)\}\s*from\s*"([^"]+)"', methods_ts, re.S):
        for name in match.group(1).split(","):
            name = name.strip().replace("type ", "").strip()
            if name:
                imports[name] = match.group(2)

    anchor = methods_ts.index("export const coreGatewayHandlers")
    body, _ = object_literal(methods_ts, methods_ts.index("{", anchor))
    spreads = re.findall(r"\.\.\.(\w+)", body)

    def resolve(spec: str) -> str:
        path = os.path.normpath(os.path.join(gateway, spec))
        return path[:-3] + ".ts" if path.endswith(".js") else path + ".ts"

    origin: dict[str, str] = {}
    description: dict[str, str] = {}
    registrar_groups: list[str] = []

    for group in spreads:
        if group not in imports:
            problems.append(f"handler group {group} has no import")
            continue
        path = resolve(imports[group])
        if not os.path.exists(path):
            problems.append(f"handler group {group} resolves to a missing file {path}")
            continue
        source = read(path)
        rel = os.path.relpath(path, src_root)
        match = re.search(r"export const " + re.escape(group) + r"\s*(?::[^=]*?)?=\s*\{", source)
        if not match:
            # Built by a registrar function rather than written as a literal.
            registrar_groups.append(group)
            continue
        literal, _ = object_literal(source, source.index("{", match.end() - 1))
        for key, offset in top_level_keys(literal):
            if key in origin:
                problems.append(f"{key} registered by both {origin[key]} and {rel}")
            origin[key] = rel
            description[key] = clean_description(comment_above(literal, offset))

    sites = scan_registration_sites(root)
    notes_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "rpc-methods-notes.json")
    with open(notes_path, encoding="utf8") as handle:
        notes = json.load(handle)

    advertised = string_list(list_test_ts, r"const ADVERTISED = \[(.*?)\] as const;")
    ws_layer = string_list(list_test_ts, r"const WS_LAYER_EXTRA_HANDLERS = \[(.*?)\] as const;")
    base_methods = string_list(list_ts, r"const BASE_METHODS = \[(.*?)\n\];")
    withheld = string_list(list_ts, r"const UNADVERTISED_METHODS = new Set\(\[(.*?)\n\]\);")

    # The registrar-built groups and the ws-layer extras: take the registration
    # site, filtered to names the runtime really answers.
    real = set(advertised) | set(withheld)
    for method, entries in sites.items():
        if method in origin or method not in real:
            continue
        rel, text = preferred(entries)
        origin[method] = rel
        description[method] = text
    for method in ws_layer:
        if method in origin:
            continue
        for name in sorted(os.listdir(os.path.join(gateway, "server-methods"))):
            if not name.endswith(".ts") or ".test." in name:
                continue
            path = os.path.join(gateway, "server-methods", name)
            source = read(path)
            hit = re.search(r'\n\s*"' + re.escape(method) + r'"\s*:', source)
            if hit:
                origin[method] = os.path.relpath(path, src_root)
                description[method] = clean_description(comment_above(source, hit.start() + 1))
                break

    core = {m for m in origin if m not in ws_layer}
    derived = sorted((set(base_methods) | core) - set(withheld))
    if derived != sorted(advertised):
        problems.append(
            "derived advertised set differs from the pinned list: "
            f"extra {sorted(set(derived) - set(advertised))}, "
            f"missing {sorted(set(advertised) - set(derived))}"
        )

    registration_order = json.load(
        open(os.path.join(gateway, "player-one-registrations", "registration-order.json"), encoding="utf8")
    )
    platform = registration_order["methods"]
    for method in platform:
        if method not in sites:
            problems.append(f"platform registration {method} has no registration call")
            continue
        rel, text = preferred(sites[method])
        origin[method] = rel
        description[method] = text

    # Hand-written descriptions win over what a comment yields.
    for method, text in notes["descriptions"].items():
        if method in origin:
            description[method] = text
        else:
            problems.append(f"rpc-methods-notes.json describes {method}, which is not a registered method")

    # Scopes.
    scope_names = {
        "READ_SCOPE": "operator.read",
        "WRITE_SCOPE": "operator.write",
        "ADMIN_SCOPE": "operator.admin",
        "APPROVALS_SCOPE": "operator.approvals",
        "PAIRING_SCOPE": "operator.pairing",
    }
    scope_of: dict[str, str] = {}
    for constant, label in scope_names.items():
        for method in string_list(scopes_ts, r"\[" + constant + r"\]: \[(.*?)\n  \],"):
            if method in scope_of and scope_of[method] != label:
                problems.append(f"{method} is classified both {scope_of[method]} and {label}")
            scope_of[method] = label
    node_methods = string_list(scopes_ts, r"const NODE_ROLE_METHODS = new Set\(\[(.*?)\n\]\);")
    admin_prefixes = string_list(scopes_ts, r"const ADMIN_METHOD_PREFIXES = \[(.*?)\] as const;")
    dual_role = string_list(scopes_ts, r"const DUAL_ROLE_METHODS = new Set\(\[(.*?)\]\);")
    exempt = re.findall(r'if \(method === "([^"]+)"\) \{\s*\n\s*return null;', methods_ts)

    control_plane = string_list(
        methods_ts, r"const CONTROL_PLANE_WRITE_METHODS = new Set\(\[(.*?)\]\);"
    )
    unshadowable = string_list(
        methods_ts, r"const UNSHADOWABLE_CORE_METHODS = new Set\(\[(.*?)\n\]\);"
    )

    every = sorted(set(advertised) | set(withheld) | set(platform))
    unclassified = []
    for method in every:
        if method in scope_of or method in node_methods:
            continue
        if any(method.startswith(prefix) for prefix in admin_prefixes):
            continue
        unclassified.append(method)
    orphan_scopes = sorted(m for m in scope_of if m not in set(every))
    missing_origin = sorted(m for m in every if m not in origin)

    return {
        "problems": problems,
        "methods": every,
        "advertised": advertised,
        "withheld": withheld,
        "platform": platform,
        "ws_layer": ws_layer,
        "base_methods": base_methods,
        "core": sorted(core),
        "origin": origin,
        "description": description,
        "scope_of": scope_of,
        "node_methods": node_methods,
        "dual_role": dual_role,
        "notes": notes,
        "admin_prefixes": admin_prefixes,
        "exempt": exempt,
        "control_plane": control_plane,
        "unshadowable": unshadowable,
        "unclassified": unclassified,
        "orphan_scopes": orphan_scopes,
        "missing_origin": missing_origin,
        "registration_order": registration_order,
        "registrar_groups": registrar_groups,
        "handler_groups": spreads,
    }


# --------------------------------------------------------------------------
# The page
# --------------------------------------------------------------------------


WORDS = {
    1: "One", 2: "Two", 3: "Three", 4: "Four", 5: "Five", 6: "Six", 7: "Seven",
    8: "Eight", 9: "Nine", 10: "Ten", 11: "Eleven", 12: "Twelve",
}


def spell(count: int, capital: bool = False) -> str:
    """Small numbers read better as words in a sentence."""
    word = WORDS.get(count, str(count))
    return word if capital else word.lower()


def scope_cell(method: str, data: dict) -> str:
    if method in data["node_methods"]:
        return "not scope checked"
    explicit = data["scope_of"].get(method)
    if explicit:
        return f"`{explicit}`"
    if any(method.startswith(prefix) for prefix in data["admin_prefixes"]):
        return "`operator.admin` (by prefix)"
    return "unclassified, defaults to `operator.write`"


def render(data: dict) -> str:
    methods = data["methods"]
    families: dict[str, list[str]] = {}
    for method in methods:
        families.setdefault(method.split(".")[0], []).append(method)

    withheld = set(data["withheld"])
    lines: list[str] = []
    add = lines.append

    add("# Runtime RPC methods")
    add("")
    add(
        "Every method name the runtime answers on its WebSocket, with the scope it requires and the code that registers it."
    )
    add("")
    add(
        "This page is generated by `generate-rpc-methods.py`. "
        "It is derived from the code rather than kept by hand, so it can be regenerated whenever the method list moves."
    )
    add("")

    add("## What a method is")
    add("")
    add(
        "A client sends a `req` frame carrying an `id`, a `method` name and optional `params`, and gets one `res` frame back. "
        "The frames and the connect handshake are described on [Protocol and connection](../runtime/protocol.md); this page is the list of names that go in the `method` field."
    )
    add("")
    add(
        f"A stock installation answers {len(methods)} of them in {len(families)} families, where a family is the part of the name before the first dot. "
        "They reach the dispatcher from four places."
    )
    add("")
    add("| Origin | Count | Where |")
    add("|---|---|---|")
    add(
        f"| Core handler groups | {len(data['core'])} | Handler maps under `runtime/src/gateway/server-methods/` "
        f"and a few beside the subsystem they belong to, composed into `coreGatewayHandlers` by `runtime/src/gateway/server-methods.ts` |"
    )
    add(
        f"| The platform registration | {len(data['platform'])} | `installPlayerOneRegistrations` in `runtime/src/gateway/player-one-registrations/install.ts`, "
        "which registers into the same map at startup; the ordered census is `registration-order.json` beside it |"
    )
    add(
        f"| The WebSocket layer | {len(data['ws_layer'])} | Built with runtime dependencies in `runtime/src/gateway/server.impl.ts` and passed to the socket as `extraHandlers` |"
    )
    add(
        "| Loaded plugins | varies | A plugin's own `registerGatewayMethod` calls, added after the list above is snapshotted |"
    )
    add("")
    add(
        "The last row is why an installation's method list is read rather than assumed. "
        "The hello frame carries the real answer for the installation you are connected to, as `features.methods`, unioned by `listGatewayMethods()` in `runtime/src/gateway/server-methods-list.ts`. "
        "A plugin can add a name but never replace one that already exists, because the platform registration and the core handlers are both in place before the plugin loader runs."
    )
    add("")

    add("## How scope is enforced")
    add("")
    add(
        "`handleGatewayRequest` in `runtime/src/gateway/server-methods.ts` authorises before it dispatches, in this order."
    )
    add("")
    add(
        "1. Role. `runtime/src/gateway/role-policy.ts` allows two roles, `operator` and `node`. A method in the node-role set is answered only for a `node` connection, and every other method only for an `operator` connection."
    )
    add(
        "2. Node connections stop there. The scope check is for operators, so the node-role methods have no scope of their own."
    )
    add("3. `operator.admin` passes everything.")
    add(
        "4. Otherwise the method's required scope is resolved in `runtime/src/gateway/method-scopes.ts`: an explicit entry first, then the prefixes "
        + ", ".join(f"`{prefix}`" for prefix in data["admin_prefixes"])
        + ", which mean `operator.admin`. An explicit entry wins over a prefix, which is how `config.get` and `config.schema.lookup` stay reads inside an admin-gated family."
    )
    add(
        "5. A method with neither is treated as `operator.write` when it is called, and as nothing at all when a credential is being minted, which is default-deny. "
        + (
            "A plugin method is usually in that position; the "
            + ", ".join(f"`{family}.*`" for family in sorted({m.split(".")[0] for m in data["unclassified"]}))
            + " methods are the core exception today."
            if data["unclassified"]
            else "Only a plugin method can be in that position today."
        )
    )
    add("")
    add(
        f"{spell(len(data['node_methods']), capital=True)} methods are in the node-role set, and they are marked in the tables below. "
        "Two exemptions sit above all of this: "
        + ", ".join(f"`{name}`" for name in data["exempt"])
        + " skips the role and scope check, so any connected client can ask whether the runtime is alive, and an internal caller holding a local runtime capability is authorised against that capability instead. "
        "The scope vocabulary itself is on [Auth, devices and API keys](../runtime/auth.md)."
    )
    add("")
    add(
        f"{spell(len(data['control_plane']), capital=True)} methods are additionally rate limited as control-plane writes: "
        + ", ".join(f"`{name}`" for name in sorted(data["control_plane"]))
        + ". "
        f"A further {spell(len(data['unshadowable']))} are marked unshadowable, so neither an extra handler nor a plugin can take them over: "
        + ", ".join(f"`{name}`" for name in sorted(data["unshadowable"]))
        + "."
    )
    add("")

    add("## How to read the tables")
    add("")
    add("| Column | Meaning |")
    add("|---|---|")
    add(
        "| Method | The name to put in the `method` field. A name marked withheld exists and answers, but is deliberately left out of the hello frame. |"
    )
    add(
        "| Scope | The operator scope required. `operator.admin` satisfies any of them, and `operator.write` satisfies a read requirement. |"
    )
    add("| Role | Blank means the operator role. `node only` means the method answers a node connection and no other. `operator + node` means both roles may call it, the shared set in `gateway/method-scopes.ts`, which is deliberately tiny. |")
    ws_files = sorted({data["origin"][m] for m in data["ws_layer"] if m in data["origin"]})
    add(
        "| Registered by | The file that registers the method, relative to `runtime/src/`. Most paths under `gateway/server-methods/` are core handler groups; "
        + " and ".join(f"`{name}`" for name in ws_files)
        + " hold the WebSocket-layer methods instead, and the rest are the platform registration surface or a subsystem's own module. |"
    )
    add(
        "| Description | Taken from a comment on the handler where the code carries one. Blank where it does not; nothing here is written for the page. |"
    )
    add("")
    add(
        "Setting things up is normally done by asking the assistant rather than by calling these methods. "
        "The assistant, the web UI and the command line all drive the same names, so a method here is also what a page in the app is doing when you use it."
    )
    add("")

    for family in sorted(families):
        add(f"## `{family}`")
        add("")
        add("| Method | Scope | Role | Registered by | Description |")
        add("|---|---|---|---|---|")
        for method in sorted(families[family]):
            name = f"`{method}`"
            if method in withheld:
                name += " (withheld)"
            role = "node only" if method in data["node_methods"] else ""
            if method in data["dual_role"]:
                role = "operator + node"
            source = data["origin"].get(method, "")
            source_cell = f"`{source}`" if source else ""
            add(
                f"| {name} | {scope_cell(method, data)} | {role} | {source_cell} | {data['description'].get(method, '')} |"
            )
        add("")
        for paragraph in data["notes"]["after_family"].get(family, []):
            add(paragraph)
            add("")

    order = data["registration_order"]
    add("## What else the platform registration contributes")
    add("")
    add(
        "`registration-order.json` is a pinned census of everything `installPlayerOneRegistrations` adds, in the order it adds it, so the ordering is a tested property rather than an accident. "
        "Besides the methods above it records:"
    )
    add("")
    add("| Kind | Count |")
    add("|---|---|")
    add(f"| Lifecycle hook installers | {len(order['hooks'])} |")
    add(f"| Tool factories | {order['toolFactories']} |")
    add(f"| Services | {len(order['services'])} |")
    add(f"| HTTP route prefixes | {len(order['routes'])} ({', '.join('`' + r + '`' for r in order['routes'])}) |")
    add(f"| CLI commands | {len(order['commands'])} |")
    add("")
    add("The tools it registers are listed on [Tools and toolsets](tools.md).")
    add("")

    events = data["notes"]["events"]
    add("## Events the methods raise")
    add("")
    add(events["intro"])
    add("")
    add("| Event | Raised after | Carries |")
    add("|---|---|---|")
    for row in events["rows"]:
        add(row)
    add("")
    add(events["footer"])
    add("")

    add("## Related")
    add("")
    add("- [Runtime overview](../runtime/README.md)")
    add("- [Protocol and connection](../runtime/protocol.md)")
    add("- [Auth, devices and API keys](../runtime/auth.md)")
    add("- [Plugin SDK and extensions](../runtime/plugins-and-extensions.md)")
    add("- [Tools and toolsets](tools.md)")
    add("")

    return "\n".join(lines)


PAGE_RELATIVE = os.path.join("docs", "technical", "reference", "rpc-methods.md")
ROW = re.compile(r"^\| `([^`]+)`(?: \(withheld\))? \|(?:[^|\n]*\|){4}", re.M)
COMMIT_LINE = re.compile(
    r"^(This page is generated by `generate-rpc-methods\.py`)(?: from commit `(?:[0-9a-f]+|unknown)`)?(\.)",
    re.M,
)


def normalize_commit(page: str) -> str:
    return COMMIT_LINE.sub(r"\1\2", page, count=1)


def check(data: dict, page: str) -> int:
    """Compare the page against what the generator renders from the code."""
    listed = set(ROW.findall(page))
    registered = set(data["methods"])
    for method in sorted(registered - listed):
        print(f"MISSING from the page: {method}", file=sys.stderr)
    for method in sorted(listed - registered):
        print(f"STALE on the page, not registered: {method}", file=sys.stderr)
    claimed = re.search(r"answers (\d+) of them", page)
    count_wrong = not claimed or int(claimed.group(1)) != len(registered)
    if count_wrong:
        print(
            f"the page says {claimed.group(1) if claimed else 'no count'}, the code registers {len(registered)}",
            file=sys.stderr,
        )
    expected = render(data)
    normalized = normalize_commit(page)
    if normalized != expected:
        diff = list(
            difflib.unified_diff(
                normalized.splitlines(),
                expected.splitlines(),
                fromfile=PAGE_RELATIVE,
                tofile="generated",
                lineterm="",
                n=0,
            )
        )
        if diff:
            for line in diff[:40]:
                print(line, file=sys.stderr)
            if len(diff) > 40:
                print(f"... ({len(diff) - 40} more diff line(s))", file=sys.stderr)
        else:
            print("line endings or trailing newline differ from generated LF output", file=sys.stderr)
        print(
            "the page differs from what the generator produces (regenerating would lose or overwrite '-' lines); "
            "put descriptions in a comment above the handler or in scripts/docs/rpc-methods-notes.json, then run: "
            "python3 scripts/docs/generate-rpc-methods.py <worktree>",
            file=sys.stderr,
        )
        return 1
    if count_wrong or listed != registered:
        print("regenerate it: python3 scripts/docs/generate-rpc-methods.py <worktree>", file=sys.stderr)
        return 1
    print(f"ok: the page matches all {len(registered)} registered methods", file=sys.stderr)
    return 0


def main() -> int:
    args = [a for a in sys.argv[1:] if a != "--check"]
    checking = len(args) != len(sys.argv) - 1
    if len(args) != 1:
        print("usage: generate-rpc-methods.py [--check] <worktree-root>", file=sys.stderr)
        return 2
    root = os.path.abspath(args[0])
    data = collect(root)

    for problem in data["problems"]:
        print(f"PROBLEM {problem}", file=sys.stderr)
    if data["missing_origin"]:
        print(f"PROBLEM no registration site for {data['missing_origin']}", file=sys.stderr)
    if data["problems"] or data["missing_origin"]:
        print("refusing to write the page" if not checking else "cannot check: the parse failed", file=sys.stderr)
        return 1

    repo = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    out = os.path.join(repo, PAGE_RELATIVE)
    if checking:
        with open(out, encoding="utf8", newline="") as handle:
            return check(data, handle.read())

    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf8", newline="\n") as handle:
        handle.write(render(data))

    families = Counter(m.split(".")[0] for m in data["methods"])
    print(f"wrote {out}", file=sys.stderr)
    print(
        f"{len(data['methods'])} methods, {len(families)} families, "
        f"{len(data['advertised'])} advertised, {len(data['withheld'])} withheld, "
        f"{len(data['platform'])} platform registrations, "
        f"{sum(1 for m in data['methods'] if data['description'].get(m))} descriptions",
        file=sys.stderr,
    )
    print(f"unclassified methods: {data['unclassified'] or 'none'}", file=sys.stderr)
    print(f"scope entries with no method: {data['orphan_scopes'] or 'none'}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
