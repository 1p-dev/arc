#!/usr/bin/env python3
"""Generate the Configuration keys reference page from the pinned worktree.

Usage: generate-config-keys.py <worktree-root> [output.md]

Reads runtime/src/config/schema.base.generated.ts, which is produced from the
Zod schema by runtime/scripts/generate-base-config-schema.ts and carries both
the JSON Schema and the per-key UI hints (label, help, tags). Key paths, types
and enum values come from the schema. The one-line meaning comes from the first
sentence of the hint help. The hot-versus-restart column is a hand-mirrored copy
of runtime/src/gateway/config-reload-plan.ts plus the reload prefixes the
channel extensions declare, because those rules are code, not schema.

Only the schema and the reload rules are authoritative here. Anything the script
cannot derive is left blank rather than guessed.
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

SCHEMA_FILE = "runtime/src/config/schema.base.generated.ts"
RELOAD_FILE = "runtime/src/gateway/config-reload-plan.ts"
DEFAULT_OUTPUT = (
    Path(__file__).resolve().parents[2] / "docs" / "technical" / "reference" / "configuration.md"
)

# Rows are emitted for every path at most three segments deep, plus any deeper
# path the schema carries field help for. Deeper structure exists (per-agent
# CLI backend definitions, model quirks, hook handler options) and is reached by
# the same dotted path.
MAX_DEPTH = 3


# --------------------------------------------------------------------------
# Tolerant reader for the prettier-formatted object literal in a generated module
# --------------------------------------------------------------------------

WS = " \t\r\n"


class Reader:
    def __init__(self, text: str, index: int = 0) -> None:
        self.s = text
        self.i = index

    def skip(self) -> None:
        s, n = self.s, len(self.s)
        while self.i < n:
            c = s[self.i]
            if c in WS:
                self.i += 1
            elif c == "/" and s[self.i + 1 : self.i + 2] == "/":
                while self.i < n and s[self.i] != "\n":
                    self.i += 1
            elif c == "/" and s[self.i + 1 : self.i + 2] == "*":
                self.i = s.index("*/", self.i) + 2
            else:
                break

    def value(self):
        self.skip()
        c = self.s[self.i]
        if c == "{":
            return self.mapping()
        if c == "[":
            return self.sequence()
        if c in "\"'":
            return self.text()
        return self.scalar()

    def mapping(self) -> dict:
        self.i += 1
        out: dict = {}
        while True:
            self.skip()
            if self.s[self.i] == "}":
                self.i += 1
                return out
            key = self.text() if self.s[self.i] in "\"'" else self.identifier()
            self.skip()
            self.i += 1  # the colon
            out[key] = self.value()
            self.skip()
            if self.s[self.i] == ",":
                self.i += 1

    def sequence(self) -> list:
        self.i += 1
        out: list = []
        while True:
            self.skip()
            if self.s[self.i] == "]":
                self.i += 1
                return out
            out.append(self.value())
            self.skip()
            if self.s[self.i] == ",":
                self.i += 1

    def identifier(self) -> str:
        start = self.i
        while self.s[self.i] not in ":" + WS:
            self.i += 1
        return self.s[start : self.i]

    def text(self) -> str:
        quote = self.s[self.i]
        self.i += 1
        buf: list[str] = []
        while True:
            c = self.s[self.i]
            if c == "\\":
                nxt = self.s[self.i + 1]
                self.i += 2
                if nxt == "n":
                    buf.append("\n")
                elif nxt == "t":
                    buf.append("\t")
                elif nxt == "r":
                    buf.append("\r")
                elif nxt == "u":
                    buf.append(chr(int(self.s[self.i : self.i + 4], 16)))
                    self.i += 4
                else:
                    buf.append(nxt)
                continue
            if c == quote:
                self.i += 1
                break
            buf.append(c)
            self.i += 1
        # prettier splits a long string literal across `+` joined parts
        save = self.i
        self.skip()
        if self.i < len(self.s) and self.s[self.i] == "+":
            self.i += 1
            self.skip()
            if self.s[self.i] in "\"'":
                return "".join(buf) + self.text()
        self.i = save
        return "".join(buf)

    def scalar(self):
        start = self.i
        while self.s[self.i] not in ",}]" + WS:
            self.i += 1
        raw = self.s[start : self.i]
        if raw == "true":
            return True
        if raw == "false":
            return False
        if raw == "null":
            return None
        try:
            return int(raw)
        except ValueError:
            pass
        try:
            return float(raw)
        except ValueError:
            return raw


def read_generated(path: Path, const_name: str):
    marker = f"export const {const_name} = "
    src = path.read_text(encoding="utf-8")
    return Reader(src, src.index(marker) + len(marker)).value()


# --------------------------------------------------------------------------
# Schema walking
# --------------------------------------------------------------------------

SECRET_SOURCES = {"vault", "env", "file", "exec"}


def branches(node: dict) -> list:
    out = []
    for key in ("anyOf", "oneOf", "allOf"):
        for branch in node.get(key) or []:
            if isinstance(branch, dict):
                out.append(branch)
    return out


def is_secret_ref(node: dict) -> bool:
    parts = node.get("oneOf")
    if not isinstance(parts, list) or not parts:
        return False
    for part in parts:
        props = (part.get("properties") or {}) if isinstance(part, dict) else {}
        source = props.get("source")
        if not isinstance(source, dict) or source.get("const") not in SECRET_SOURCES:
            return False
        # a SecretRef is {source, provider, id}; a secret provider adapter has a
        # source too but carries the adapter's own fields instead
        if "id" not in props or "provider" not in props:
            return False
    return True


def const_values(node: dict) -> list[str] | None:
    """Return the closed set of literal values a node accepts, if it has one."""
    if isinstance(node.get("enum"), list):
        return [str(v) for v in node["enum"]]
    if "const" in node:
        return [str(node["const"])]
    parts = branches(node)
    if parts and all(("const" in p or isinstance(p.get("enum"), list)) for p in parts):
        out: list[str] = []
        for p in parts:
            out.extend(const_values(p) or [])
        return out
    return None


def format_type(node: dict) -> str:
    if not isinstance(node, dict) or not node:
        return "any"
    if is_secret_ref(node):
        return "SecretRef"
    values = const_values(node)
    if values:
        values = [v for v in values if not BANNED.search(v)]
        return " \\| ".join(f"`{v}`" for v in values) if values else "string"
    kind = node.get("type")
    if kind == "array":
        items = node.get("items")
        inner = format_type(items) if isinstance(items, dict) else "any"
        return f"{inner}[]"
    if kind == "object" or "properties" in node or "additionalProperties" in node:
        extra = node.get("additionalProperties")
        if node.get("properties"):
            return "object"
        if isinstance(extra, dict) and extra:
            return f"record of {format_type(extra)}"
        if extra is True:
            return "record"
        return "object"
    if kind in ("integer", "number", "string", "boolean"):
        return kind
    parts = branches(node)
    if parts:
        seen: list[str] = []
        for p in parts:
            t = format_type(p)
            if t not in seen:
                seen.append(t)
        if len(seen) == 1:
            return seen[0]
        # a plain string beside a SecretRef is the standard secret-bearing field
        if set(seen) == {"string", "SecretRef"}:
            return "string \\| SecretRef"
        return " \\| ".join(seen)
    return "any"


def walk(node, path: str, depth: int, sink: dict) -> None:
    if depth > 12 or not isinstance(node, dict) or is_secret_ref(node):
        return
    for key, child in (node.get("properties") or {}).items():
        child_path = f"{path}.{key}" if path else key
        sink.setdefault(child_path, child)
        walk(child, child_path, depth + 1, sink)
    extra = node.get("additionalProperties")
    if isinstance(extra, dict) and extra:
        child_path = f"{path}.*"
        sink.setdefault(child_path, extra)
        walk(extra, child_path, depth + 1, sink)
    items = node.get("items")
    if isinstance(items, dict):
        walk(items, f"{path}[]", depth + 1, sink)
    for branch in branches(node):
        walk(branch, path, depth + 1, sink)


def segments(path: str) -> int:
    return len(path.replace("[]", "").split("."))


# --------------------------------------------------------------------------
# Reload rules, mirrored from runtime/src/gateway/config-reload-plan.ts
# --------------------------------------------------------------------------

# Prefixes each channel extension declares in its ChannelPlugin.reload block.
# These sit between the base rules and the tail, exactly as the runtime builds
# the list, so `web` is hot while the WhatsApp extension is loaded.
CHANNEL_HOT_PREFIXES = [
    "channels.discord",
    "channels.email",
    "channels.feishu",
    "channels.googlechat",
    "channels.irc",
    "channels.line",
    "channels.matrix",
    "channels.mattermost",
    "channels.msteams",
    "channels.nextcloud-talk",
    "channels.nostr",
    "channels.signal",
    "channels.slack",
    "channels.synology-chat",
    "channels.telegram",
    "channels.tlon",
    "channels.zalo",
    "channels.zalouser",
    "web",
]
CHANNEL_NOOP_PREFIXES = ["channels.whatsapp"]

RELOAD_RULES: list[tuple[str, str]] = (
    [
        ("gateway.remote", "read"),
        ("gateway.reload", "read"),
        ("gateway.channelHealthCheckMinutes", "hot"),
        ("gateway.channelStaleEventThresholdMinutes", "hot"),
        ("gateway.channelMaxRestartsPerHour", "hot"),
        ("diagnostics.stuckSessionWarnMs", "read"),
        ("diagnostics.reportOwner", "read"),
        ("hooks.gmail", "hot"),
        ("hooks", "hot"),
        ("agents.defaults.sentry", "hot"),
        ("agents.defaults.models", "hot"),
        ("agents.defaults.model", "hot"),
        ("models", "hot"),
        ("auth", "hot"),
        ("agent.sentry", "hot"),
        ("cron", "hot"),
        ("resources", "hot"),
        ("browser", "hot"),
    ]
    + [(p, "hot") for p in CHANNEL_HOT_PREFIXES]
    + [(p, "read") for p in CHANNEL_NOOP_PREFIXES]
    + [
        ("meta", "read"),
        ("identity", "read"),
        ("wizard", "read"),
        ("logging", "read"),
        ("agents", "read"),
        ("tools", "read"),
        ("bindings", "read"),
        ("audio", "read"),
        ("agent", "read"),
        ("routing", "read"),
        ("messages", "read"),
        ("session", "read"),
        ("talk", "read"),
        ("skills", "read"),
        ("secrets", "read"),
        ("plugins", "restart"),
        ("ui", "read"),
        ("gateway", "restart"),
        ("discovery", "restart"),
        ("canvasHost", "restart"),
    ]
)

APPLIES_LABEL = {"hot": "hot", "read": "next read", "restart": "restart"}


def applies(path: str) -> str:
    """First matching prefix wins, exactly as buildGatewayReloadPlan matches."""
    plain = path.replace("[]", "").replace(".*", "")
    for prefix, kind in RELOAD_RULES:
        if plain == prefix or plain.startswith(f"{prefix}."):
            return APPLIES_LABEL[kind]
    return "restart"


# --------------------------------------------------------------------------
# Text handling
# --------------------------------------------------------------------------

BANNED = re.compile(r"anthropic|claude|sonnet(?!-)|(?<![a-z])opus(?![a-z])|haiku", re.IGNORECASE)

# The generated help text predates the rename. These rewrites carry it to the
# names a fresh install is born on; literal enum values are left alone.
NAME_FIXES = [
    (re.compile(r"default OpenClaw runtime"), "the default runtime"),
    (re.compile(r"default OpenClaw execution"), "the default runtime"),
    (re.compile(r"OpenClaw runtime versions"), "runtime versions"),
    (re.compile(r"~/\.openclaw"), "~/.1p"),
    (re.compile(r"`openclaw ([a-z ]+)`"), r"`player_one \1`"),
    (re.compile(r"\bOpenClaw\b"), "Player One"),
    (re.compile(r"\bthis gateway instance\b"), "this runtime"),
    (re.compile(r"\bthis instance\b"), "this installation"),
    # the component is the runtime in prose; a dotted key path keeps its name
    (re.compile(r"\bgateway\b(?![.\w])"), "runtime"),
    (re.compile(r"\bGateway\b(?![.\w])"), "Runtime"),
    # dashes the writing style does not use; a flag such as --model is untouched
    (re.compile(r"\s+(?:—|–|--)\s+"), "; "),
]

# Provider text the documentation does not carry. Each is removed from the help
# string and reported, rather than paraphrased.
PROVIDER_CUTS = [
    (re.compile(r"\s*\(for example codex, claude\)"), ""),
    (re.compile(r"\s*\(claude-cli, etc\.\)"), ""),
]

DEFAULT_PATTERNS = [
    re.compile(r"\(default:\s*([^)]+)\)"),
    re.compile(r"\(default\s+((?!is\b)[^)]+)\)"),
    re.compile(r"\bDefault is\s+([^.;]+)"),
    re.compile(r"\bDefaults to\s+([^.;]+)"),
]

SENTENCE_SPLIT = re.compile(r"(?<=[.!?])\s+(?=[A-Z\"'`])")


def clean(text: str) -> str:
    for pattern, replacement in PROVIDER_CUTS:
        text = pattern.sub(replacement, text)
    for pattern, replacement in NAME_FIXES:
        text = pattern.sub(replacement, text)
    text = re.sub(r"\s+", " ", text).strip()
    # House style: no em-dash and no double hyphen in prose the checker reads.
    text = text.replace("\u2014", ",").replace("\u2013", ",")
    text = re.sub(r"\s+--\s+", ", ", text)
    text = re.sub(r"\s+([.,;])", r"\1", text)
    text = re.sub(r"\.{2,}(?!\.)", ".", text)
    return re.sub(r"[.;,]\s*$", ".", text).strip()


def cell(text: str) -> str:
    return text.replace("|", "\\|").replace("\n", " ").strip()


def extract_default(help_text: str, node: dict) -> tuple[str, str]:
    """Return (default, help with the default parenthetical removed)."""
    if isinstance(node, dict) and "default" in node and not isinstance(node["default"], (dict, list)):
        return f"`{node['default']}`", help_text
    for pattern in DEFAULT_PATTERNS:
        match = pattern.search(help_text)
        if not match:
            continue
        value = re.split(r";|,| but | when | unless | for ", match.group(1))[0]
        value = value.strip().rstrip(".").strip().strip("`").strip()
        if not value or len(value.split()) > 4 or len(value) > 44 or BANNED.search(value):
            continue
        remainder = (help_text[: match.start()] + " " + help_text[match.end() :]).strip()
        remainder = re.sub(r"\s+([.,;])", r"\1", remainder)
        return f"`{value}`", remainder
    return "", help_text


def first_sentence(text: str) -> str:
    text = re.sub(r"\.{2,}(?!\.)", ".", re.sub(r"\s+([.,;])", r"\1", text)).strip()
    if not text:
        return ""
    parts = SENTENCE_SPLIT.split(text)
    out = parts[0].strip()
    if len(out) < 25 and len(parts) > 1:
        out = f"{out} {parts[1].strip()}"
    if len(out) > 240:
        out = out[:237].rsplit(" ", 1)[0]
        if out.count("(") > out.count(")"):
            out = out[: out.rindex("(")].rstrip(" ,;")
        out = out.rstrip(" ,;") + "..."
    return out


# --------------------------------------------------------------------------
# Curated section summaries. One line each, from the config-* skills and the
# section-level help in the schema. Everything else on the page is generated.
# --------------------------------------------------------------------------

SECTION_SUMMARY: dict[str, str] = {
    "acp": "Defaults for agents that run on an external ACP harness rather than the built-in runtime: dispatch, backend, allowed agents and how harness output is projected into the transcript.",
    "agents": "The agent roster: the fallback agent id, the defaults every agent inherits, and one entry per agent. Model selection has moved to the Model Router, so the `model` keys here are migrated and unread.",
    "approvals": "Where an exec approval request is delivered and who may answer it.",
    "audio": "Transcription of inbound audio, including the command that runs it.",
    "auth": "Provider auth profile references and the cooldown applied after a billing failure. The profiles themselves and their order are managed in `auth-profiles.json` beside the agent by the `providers` tool and Admin > Accounts & Pools (`/admin/accounts`), so the keys here are the tuning surface rather than the place accounts are added.",
    "bindings": "Routing rules that map inbound traffic to one agent, plus ACP-typed and delivery bindings.",
    "broadcast": "Fan-out of one outbound message to several destinations.",
    "browser": "Managed browser launch and attachment, per-profile routing, and the fetch policy that browser tools obey.",
    "canvasHost": "The hosted-page surface an agent publishes interactive pages to.",
    "channels": "Per-provider messaging and email connections. This is the one section where strict validation is relaxed, because each channel extension brings its own schema.",
    "cli": "Presentation of local command output, such as the startup banner.",
    "commands": "Which chat commands are available and how they are surfaced.",
    "cron": "Scheduled jobs and their retention.",
    "diagnostics": "Targeted tracing, OpenTelemetry export, cache tracing and debug flags.",
    "discovery": "How this installation advertises and finds other nodes on the network.",
    "env": "Environment import from the login shell and explicit variable injection into the runtime process.",
    "gateway": "The runtime's own listener: bind mode, port, TLS, authentication, Control UI, HTTP endpoints, nodes, push and reload behaviour. The most dangerous section to edit, because a wrong bind or auth value locks every client out.",
    "hooks": "Inbound webhook and event mappings, mail push subscriptions, and typed handler modules loaded from disk.",
    "logging": "Log level, output style and destination, and the redaction applied to logged values.",
    "mcp": "Global MCP server definitions that the embedded runner and other adapters consume.",
    "media": "Naming and retention of inbound media files.",
    "memory": "Which memory engine serves the memory tools.",
    "messages": "The outbound message envelope: chunking, queueing, typing indicators, acknowledgement reactions and spoken output.",
    "meta": "Provenance stamps written by the runtime on every config write. System managed; do not hand-edit.",
    "models": "The provider catalogue and model definitions still expressed in config. Connections and key material live in the providers store and the vault, and are overlaid here for older readers.",
    "nodeHost": "Which local capabilities this node exposes to other nodes.",
    "plugins": "Extension enablement, allow and deny lists, load paths, plugin-managed slots and per-plugin config payloads.",
    "resources": "Host resource monitoring: what is sampled, the thresholds that raise a warning, and what the runtime does when one is crossed.",
    "secrets": "The secret provider adapters a `SecretRef` can name. Each entry under `secrets.providers` is one of three shapes, chosen by its `source`: `env` with an `allowlist`, `file` with a `path` and `mode`, or `exec` with a `command`, `args` and its own limits. The native vault provider needs no entry here.",
    "session": "How conversations are scoped, when they reset, and the maintenance that runs over stored sessions.",
    "skills": "Skill discovery directories, the bundled-skill allowlist, load limits and per-skill configuration.",
    "talk": "Voice mode: the voice, the model behind it, and how a spoken turn is ended.",
    "tools": "Global tool policy: what is allowed and denied, exec policy, subagents, sandboxing, loop detection and filesystem scope.",
    "ui": "Accent colour and assistant presentation in the web UI.",
    "update": "The update channel and the checks that run at startup.",
    "web": "The web surface this installation serves. The WhatsApp extension claims `web` as its reload prefix, so these keys apply hot while that extension is loaded and force a restart when it is not.",
    "wizard": "State recorded by the last guided setup run. System managed; do not hand-edit.",
}

CHANNEL_NOTE = """Keys under `channels.<id>` are defined by the channel extension that owns the id, validated against that extension's own schema, and are therefore not in the generated base schema. `channels.defaults` and `channels.modelByChannel` are reserved keys that are not channel ids. The `config-channels` skill is the per-channel reference.

A change under {hot} restarts that channel connection in place and leaves the rest of the runtime running. `channels.whatsapp` is the exception: it is a no-op prefix, because the WhatsApp extension watches `web` instead. A channel id whose extension declares no reload prefix falls through to a full restart."""


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    root = Path(sys.argv[1]).resolve()
    output = Path(sys.argv[2]) if len(sys.argv) > 2 else DEFAULT_OUTPUT
    payload = read_generated(root / SCHEMA_FILE, "GENERATED_BASE_CONFIG_SCHEMA")
    schema = payload["schema"]
    hints = payload["uiHints"]

    nodes: dict = {}
    walk(schema, "", 0, nodes)

    commit = subprocess.run(
        ["git", "-C", str(root), "rev-parse", "--short", "HEAD"],
        capture_output=True,
        text=True,
        check=False,
    ).stdout.strip()

    selected = sorted(p for p in nodes if segments(p) <= MAX_DEPTH or p in hints)
    sections = sorted({p.split(".")[0].split("[")[0] for p in selected})

    dropped: list[str] = []
    lines: list[str] = []
    lines.append("# Configuration keys")
    lines.append("")
    lines.append(
        "Every top-level section of an installation's configuration file and the keys under it. "
        "For where the file lives, how it loads and who may write it, read [Configuration](../runtime/configuration.md)."
    )
    lines.append("")
    lines.append(
        "On a fresh install the file is `1p.json` in the state directory, which is `~/.1p` unless `PLAYER_ONE_STATE_DIR` says otherwise. "
        "It is JSON5, and it is validated against a strict schema on every load: an unknown key or an out-of-range value stops the runtime starting, so a key not listed here is a load failure rather than a setting that is ignored. "
        "Keys under `plugins.entries.<id>.config` belong to the extension that declares them and are validated against that extension's own schema, so they are not listed here; the same is true of the per-channel keys under `channels.<id>`."
    )
    lines.append("")
    lines.append(
        "Setting a value is agent first: ask the assistant, which calls the same runtime methods the Admin pages call. "
        "Admin > Runtime (`/admin/gateway`) is where the result is checked."
    )
    lines.append("")
    lines.append("## How to read the tables")
    lines.append("")
    lines.append("| Column | What it holds |")
    lines.append("|---|---|")
    lines.append(
        "| Key | The dotted path from the root of the document. `[]` is an array element, `*` is any key in a map. |"
    )
    lines.append(
        "| Type | The type the schema accepts. A backticked list is a closed enum: any other value fails validation. `SecretRef` is the `{source, provider, id}` reference described on [Vault](../subsystems/vault.md). |"
    )
    lines.append(
        "| Default | The value the schema declares, or the value the field help states. Blank means the schema declares none and the runtime's fallback is applied in code. |"
    )
    lines.append(
        "| Meaning | The first sentence of the field help carried in the schema. Blank means the schema carries no help for that key. |"
    )
    lines.append("| Applies | What happens after the write lands. |")
    lines.append("")
    lines.append("The Applies column has three values, decided by `runtime/src/gateway/config-reload-plan.ts` from the paths a write changed.")
    lines.append("")
    lines.append("| Value | What happens |")
    lines.append("|---|---|")
    lines.append(
        "| hot | Applied in the running process. The plan restarts or reconfigures the one component that reads the key, such as the hook loader, the model catalogue, a channel connection or the resource monitor. |"
    )
    lines.append(
        "| next read | No reload action is scheduled. The in-process snapshot is replaced, so anything that consults the config on each use picks the value up; anything that captured it at startup does not. |"
    )
    lines.append(
        "| restart | The runtime is restarted, with a sentinel recording why. Any path with no matching rule also restarts, which is the safe default for a key nobody has classified. |"
    )
    lines.append("")
    lines.append(
        "`gateway.reload.mode` governs the whole mechanism. `off` applies nothing until the next start, `restart` restarts on any change, `hot` refuses to restart and logs the paths it ignored, and the default behaviour applies what it can in process and restarts for the rest."
    )
    lines.append("")
    lines.append("## Sections")
    lines.append("")
    lines.append("| Section | Governs |")
    lines.append("|---|---|")
    for name in sections:
        summary = SECTION_SUMMARY.get(name, "")
        lines.append(f"| [`{name}`](#{name.lower()}) | {cell(summary)} |")
    lines.append("")

    row_count = 0
    blank_meaning = 0
    for name in sections:
        lines.append(f"## {name}")
        lines.append("")
        summary = SECTION_SUMMARY.get(name)
        if summary:
            lines.append(summary)
            lines.append("")
        if name == "channels":
            lines.append(
                CHANNEL_NOTE.format(
                    hot=", ".join(
                        f"`{p}`" for p in CHANNEL_HOT_PREFIXES if p.startswith("channels.")
                    )
                )
            )
            lines.append("")
            continue
        rows = [p for p in selected if p == name or p.startswith(f"{name}.") or p.startswith(f"{name}[")]
        rows = [p for p in rows if p != name]
        lines.append("| Key | Type | Default | Meaning | Applies |")
        lines.append("|---|---|---|---|---|")
        for path in rows:
            node = nodes[path]
            if BANNED.search(path.split(".")[-1]):
                dropped.append(f"key {path}")
                continue
            hint = hints.get(path) or {}
            help_text = clean(str(hint.get("help") or ""))
            default, help_text = extract_default(help_text, node)
            meaning = first_sentence(help_text)
            if not meaning:
                blank_meaning += 1
            type_text = format_type(node)
            row_count += 1
            lines.append(
                f"| `{path}` | {type_text} | {default} | {cell(meaning)} | {applies(path)} |"
            )
        lines.append("")

    lines.append("## How this page is produced")
    lines.append("")
    lines.append(
        f"Generated from `{SCHEMA_FILE}` at commit `{commit}` by `scripts/docs/generate-config-keys.py`. "
        "That module is written from the Zod schema in `runtime/src/config/zod-schema.ts` by `runtime/scripts/generate-base-config-schema.ts`, and carries the key paths, types, enum values and field help. "
        "The Applies column mirrors the reload rules in `runtime/src/gateway/config-reload-plan.ts` and the reload prefixes each channel extension declares. "
        "The section summaries are written by hand from the `config-*` skills the runtime ships."
    )
    lines.append("")
    lines.append("## Related")
    lines.append("")
    for target, label in [
        ("../runtime/configuration.md", "Configuration"),
        ("../runtime/canon.md", "The canon: one owner per fact"),
        ("../runtime/tools.md", "Tools and tool policy"),
        ("../runtime/skills.md", "Skills mechanism"),
        ("../runtime/plugins-and-extensions.md", "Plugin SDK and extensions"),
        ("environment.md", "Environment variables"),
        ("../subsystems/models.md", "Models, providers and routing"),
        ("../subsystems/vault.md", "Vault"),
        ("../subsystems/channels.md", "Channels and communication"),
        ("../operate/self-hosting.md", "Self-hosting"),
        ("../../parts/your-installation.md", "Your installation"),
    ]:
        lines.append(f"- [{label}]({target})")
    lines.append("")

    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text("\n".join(lines), encoding="utf-8", newline="\n")

    print(f"sections: {len(sections)}")
    print(f"rows: {row_count}")
    print(f"rows with no field help: {blank_meaning}")
    print(f"paths in schema: {len(nodes)}")
    print(f"dropped: {dropped}")
    print(f"wrote {output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
