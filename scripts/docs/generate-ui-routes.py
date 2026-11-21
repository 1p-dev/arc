#!/usr/bin/env python3
"""Generate the UI routes reference page.

Usage: generate-ui-routes.py <worktree-root>

Extracts:
  ui/src/App.tsx                      the route table
  ui/src/components/nav/nav-tree.ts   labels, groups and gates for both menus
  ui/src/lib/legacy-routes.ts         the permanent redirect map
  ui/src/lib/project-routes.ts        the PROJECT_ROUTE constant

Joins them and writes the page to
  docs/technical/reference/ui-routes.md
relative to the repository this script lives in, or to the path given by
--out. A cross-check against runtime/assets/skills/web-ui-pages/SKILL.md and
admin-ui-pages/SKILL.md is printed to stderr; it is a report, not page content.

The route list, the menu labels, the group structure, the gates and the
redirects are all extracted. The one-line "what the page is" column is a
curated table below, because no such sentence exists in the source in a form
that follows the documentation's naming rules. A route with no entry in that
table is emitted with an empty cell and named on stderr, so a new route shows
up as a gap rather than drifting silently.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

# --------------------------------------------------------------------------
# Label rules from the technical writing brief. The relabel is ruled and
# pending in the UI, so the page writes the new names and says the code still
# carries the old ones.
# --------------------------------------------------------------------------

GROUP_LABEL_OVERRIDES = {"Instance": "Installation"}
LEAF_LABEL_OVERRIDES = {"/admin/gateway": "Runtime"}

# --------------------------------------------------------------------------
# Curated one-liners. British English, no em-dash, no double hyphen, prose says
# runtime and installation.
# --------------------------------------------------------------------------

DESCRIPTIONS: dict[str, str] = {
    # Main menu
    "/": "A fresh chat with the main assistant.",
    "/dashboard": "Landing page: active work, recent agents and quick actions.",
    "/new-chat": "Asks which project a new chat is for: every project, and New project. Picking one switches the scope to it and opens a blank chat there.",
    "/automations": "Jobs, flows and scheduled tasks in one feed.",
    "/manage/flows": "Every flow, grouped by what needs attention, with what starts it and its recent runs; tabs for runs, providers and configs.",
    "/jobs": "The job list, one tab per state.",
    "/cron": "Scheduled jobs, timers and their run history.",
    "/agents": "The agent gallery, with a tab per tag.",
    "/manage/active-agents/by-project": "Live agent conversations, grouped by project, with a stop control.",
    "/project": "The selected project: its details, members and resources.",
    "/manage/memories": "Memory Spaces: browse, edit and delete what agents saved.",
    "/workspaces": "Workspaces: browse and edit files, upload, and connect cloud storage.",
    "/manage/contacts": "The contacts directory.",
    "/manage/teams": "The teams in the project on screen (every team in All projects or with Projects off), one row a team, with New team.",
    "/apps": "Every Arc app, one row each: Arc's own and those of the project on screen (every project's in All projects), with where each comes from, Open for Arc's own apps, an On the menu switch, and a note on a project's app that it needs approval before it can open.",
    # Admin
    "/admin": "The Admin landing page and a directory of every page under it.",
    "/admin/resources": "Live machine health: memory, CPU, storage, pressure and processes.",
    "/admin/gateway": "Connection details, live status, the Advanced and Development toggles, cache flush, restart and component versions.",
    "/admin/branding": "The name, logo and app icon everyone sees.",
    "/admin/user": "Your own name, role and picture, and the theme for this browser.",
    "/admin/usage": "Token and cost usage by provider, model and agent.",
    "/admin/backups": "Export and import projects or selected resources as zip archives.",
    "/admin/accounts": "Your accounts with AI providers, what each is used for, and the order they are tried in.",
    "/admin/harnesses": "The coding harnesses Arc runs, each on its own tab: its own list of accounts, which you add to, take out of and order, and where each stands, what it does when one reaches its limit, its model, and its live sessions.",
    "/admin/harnesses/:harness": "A tab on Admin > AI Providers > Harnesses.",
    "/admin/models": "The model chain agents use when no routing rule matches.",
    "/admin/images": "The model used for image generation, separate from the agent chain.",
    "/admin/voice": "Voice health and the default voice assignments.",
    "/admin/endpoints": "The OpenAI-compatible endpoint external apps call for raw model access.",
    "/admin/channels": "Messaging and email connections: connect, test and inspect status.",
    "/admin/webhooks": "Inbound webhook endpoints that trigger flows and agents.",
    "/admin/alerts": "What the platform contacts you about, and where it arrives.",
    "/admin/vault": "Encrypted keys, passwords, bundles and secure notes. Stored values are never shown.",
    "/admin/api-keys": "The keys external apps authenticate with to reach the LLM endpoints.",
    "/admin/devices": "Paired devices: pair a new one or revoke access.",
    "/admin/engram": "The Memory Space sleep coordinator: queue, runs and health.",
    "/admin/skills": "The shared skill catalogue: browse, search and preview.",
    "/admin/fold": "Search indexing across Fold items: health, contents and controls.",
    "/admin/search": "Chat cache and full-text index diagnostics, and the rebuild controls.",
    "/admin/logs": "Live-tailing log viewer with filters and time ranges.",
    "/admin/observe": "Read-only trace viewer: prompts, tools loaded and token counts per turn.",
    "/admin/development-testing": "Internal test surfaces, including disk-health simulation.",
    "/admin/voice-harness": "A standalone voice chat page for voice-only use and diagnostics.",
    # No menu row
    "/chat/*": "One chat. A single segment is an agent id and opens a blank chat; three or more segments starting with `agent` are a saved session.",
    "/activity": "Cross-job activity feed: the operator inbox and agent-to-agent traffic.",
    "/search": "Cross-index search over jobs, agents, chats and files.",
    "/trash": "Deleted chats: preview, restore or delete for good.",
    "/agents/all": "`ALL-AGENTS.md`, the instructions loaded for every agent on the site.",
    "/agents/tag/:tag": "The agent gallery filtered to one tag.",
    "/agents/:name/*": "One agent. Tabs are `info` (the bare route), `skills`, `workspace`, `task`, `projects` and `advanced`; Advanced adds a second segment, one of `models`, `voice`, `tools`, `prompt`, `memory` or `dangerous`.",
    "/jobs/view/:view": "One job state. Slugs are `all`, `active`, `needs-input`, `paused`, `completed`, `failed`, `cancelled`, `archived` and `working`, the last of which has no tab and exists for the server-side counts. `/jobs` is All. An unknown slug falls back to All rather than failing.",
    "/jobs/:jobId/*": "One job. Tabs are `team` (the default), `tasks`, `plan`, `files`, `messages`, `activity` and `projects`; the Team tab takes a further task id and an optional session id.",
    "/automations/:view": "One feed of the Automations hub: `overview`, `active`, `completed` or `failed`.",
    "/workspaces/all": "The workspace list, unfiltered.",
    "/workspaces/manual": "The workspace list filtered to workspaces a person made.",
    "/workspaces/agent": "The workspace list filtered to agent-owned workspaces.",
    "/workspaces/job": "The workspace list filtered to job-owned workspaces.",
    "/workspaces/:workspaceId": "One workspace: browse, preview, search, upload, download and edit its files.",
    "/manage/flows/library": "The flow list. With `?flow=<name>&ws=<id>` it redirects to that flow's page.",
    "/manage/flows/runs": "Every flow run, live ones first.",
    "/manage/flows/flow/:workspaceId/:flowName": "One flow's page: what needs attention, its triggers, its accepted build and acceptance tests, its latest runs.",
    "/manage/flows/flow/:workspaceId/:flowName/:tab": "One tab of a flow's page: `runs`, `definition` (steps, lint and requirements) or `projects`.",
    "/manage/flows/providers": "Shared trigger provider configuration for flows.",
    "/manage/flows/configs": "Shared flow and provider configuration files.",
    "/manage/flows/:runId": "One flow run: a summary, then the live visualiser beside its facts, inputs, result and event log.",
    "/manage/active-agents/by-project/:projectId": "Live agent conversations in one project.",
    "/manage/memories/:slug": "One Memory Space, on its Readme tab.",
    "/manage/memories/:slug/:tab": "One tab of a Memory Space: `read`, `write`, `files`, `fold`, `access`, `sleep` and, when Projects is on, `projects`.",
    "/manage/teams/:teamId": "One team, on its first tab, labelled with the team's name: the team with Edit team, its description and projects, its members as rows with Add member, and a small read-only chart beside them. The team and its members are edited in sheets.",
    "/manage/teams/:teamId/:tab": "`projects`, when Projects is on: the projects the team is in. Any other segment, `members` (the old Members tab) included, and `projects` with Projects off, goes to the team's first tab.",
    "/cron/:jobId": "One scheduled job, opened on its run history.",
    "/cron/:jobId/:runTs": "One past run of a scheduled job.",
    "/debug/sessions": "The conversation inspector: raw sessions as the runtime stores them.",
    "/test-voice": "A voice test page.",
    "/test-bootstrap": "The first-run bootstrap chat, rendered outside the app shell.",
    "/connect-device": "Sidekick's consent step: approve connecting the named computer to this installation, then hand the companion back a one-time code.",
    "*": "The not-found page.",
    "/admin/phone-lines": "Telephone lines connected to this installation, and the calls they carried.",
    "/admin/usage/calls": "One row per call external apps made through the LLM endpoints.",
    "/admin/backups/:tab": "One Backups tab: `projects` (also the bare route), `agents`, `skills`, `flows-jobs`, `workspaces`, `memory-spaces`, `scheduled-tasks`, `contacts`, `import` or `audit`.",
    "/admin/models/effort": "Thinking effort defaults, global and per model.",
    "/admin/models/routing": "First-match rules sending particular work to particular models.",
    "/admin/models/simulate": "Try a request without sending it and see which rule and model would take it.",
    "/admin/alerts/:tab": "One Alerts tab: `routing` (also the bare route), `channels` or `history`.",
    "/project/*": "The project tabs. `/project` is Overview; the rest are `/project/agents`, `/project/automations` with `flows` and `scheduled-tasks` under it, `/project/manage` (Resources: contact lists) with `team` (Teams) and `skills` under it, `/project/knowledge` with `workspaces` and `fold-sources` under it, `/project/instructions` and `/project/advanced`.",
    "/admin/vault/*": "The Vault tabs `items`, `requests` and `activity`, and one item at `/admin/vault/<itemId>` with `overview`, `requests` and `activity` under it.",
    "/admin/engram/history": "Past sleep runs and how each ended.",
    "/admin/engram/settings": "Sleep scheduling, health checks and the operator-only recovery controls.",
    "/admin/search/index": "What agents can search through, and the rebuild for it.",
    "/admin/search/runs": "The last fifty indexing runs with outcome, duration and counts.",
    "/admin/observe/conversations": "Conversation-level diagnostics inside Observe.",
}

REACHED_VIA: dict[str, str] = {
    "/chat/*": "The composer, the sidebar chat list, and any link an agent writes.",
    "/activity": "The operator inbox in the header, and the Dashboard messages card.",
    "/search": "The search box in the header.",
    "/trash": "The bin icon on the sidebar user card.",
    "/new-chat": "**New chat** in the sidebar while the scope is All projects.",
    "/agents/all": "The **All agents** button in the agent gallery header.",
    "/agents/tag/:tag": "A tag tab on the agent gallery.",
    "/agents/:name/*": "An agent card in the gallery.",
    "/jobs/view/:view": "A state tab on the Jobs page.",
    "/jobs/:jobId/*": "A job row on the Jobs page, or a link an agent writes.",
    "/automations/:view": "A feed tab on the Automations hub.",
    "/workspaces/all": "A type tab on the Files page.",
    "/workspaces/manual": "A type tab on the Files page.",
    "/workspaces/agent": "A type tab on the Files page.",
    "/workspaces/job": "A type tab on the Files page.",
    "/workspaces/:workspaceId": "A workspace card on the Files page.",
    "/manage/flows/library": "A tab on the Flows page.",
    "/manage/flows/runs": "A tab on the Flows page.",
    "/manage/flows/providers": "A tab on the Flows page.",
    "/manage/flows/configs": "A tab on the Flows page.",
    "/manage/flows/:runId": "A run row on the Flows page, a flow's page or the Dashboard.",
    "/manage/flows/flow/:workspaceId/:flowName": "A flow row on the Flows page, or a step that calls another flow.",
    "/manage/flows/flow/:workspaceId/:flowName/:tab": "A tab on a flow's page.",
    "/manage/active-agents/by-project/:projectId": "A project group on the Active Agents page.",
    "/manage/memories/:slug": "A Memory Space card on the Memories page.",
    "/manage/memories/:slug/:tab": "A tab inside one Memory Space.",
    "/manage/teams/:teamId": "A team's row, or Open in its menu, on the Teams page; New team opens the new team here.",
    "/manage/teams/:teamId/:tab": "The Projects tab on a team's page, or Change beside the team's projects.",
    "/cron/:jobId": "A job row on the Scheduled page.",
    "/cron/:jobId/:runTs": "A run row in a scheduled job's history.",
    "/debug/sessions": "By URL only.",
    "/test-voice": "By URL only.",
    "/test-bootstrap": "By URL only. It renders outside the app shell, so there is no menu or header.",
    "/connect-device": "The Sidekick companion opens it in the default browser during sign-in. It renders outside the app shell, behind the normal login.",
    "*": "Any path that matches nothing above.",
    "/admin/usage/calls": "A tab on Admin > Installation > Usage.",
    "/admin/backups/:tab": "A tab on Admin > Installation > Backups.",
    "/admin/models/effort": "A tab on Admin > Models > Agent Models.",
    "/admin/models/routing": "A tab on Admin > Models > Agent Models.",
    "/admin/models/simulate": "A tab on Admin > Models > Agent Models.",
    "/admin/alerts/:tab": "A tab on Admin > Connections > Alerts.",
    "/project/*": "A tab on Manage > Project.",
    "/admin/vault/*": "Tabs on Admin > Security > Vault, and an item card there.",
    "/admin/engram/history": "A tab on Admin > Memory > Engram.",
    "/admin/engram/settings": "A tab on Admin > Memory > Engram.",
    "/admin/search/index": "A tab on Admin > Memory > Chat Index.",
    "/admin/search/runs": "A tab on Admin > Memory > Chat Index.",
    "/admin/observe/conversations": "A tab on Admin > Developer > Observe.",
}

# Redirects declared outside legacy-routes.ts, each with the file that owns it.
OTHER_REDIRECTS = [
    ("/projects and anything under it", "/project", "ui/src/App.tsx"),
    ("/manage/active-agents", "/manage/active-agents/by-project", "ui/src/App.tsx"),
    ("/admin/branding/user", "/admin/user", "ui/src/App.tsx"),
    ("/admin/vault", "/admin/vault/items", "ui/src/pages/Vault.tsx"),
    ("/agents/<name>/chat", "/chat/<agentId>", "ui/src/pages/AgentDetail.tsx"),
]

GATE_TEXT = {
    "projects": "`projects`",
    "concreteProject": "`concreteProject`",
    "advanced": "`advanced`",
    "development": "`development`",
}


# --------------------------------------------------------------------------
# Extraction
# --------------------------------------------------------------------------

def read(root: Path, rel: str) -> str:
    return (root / rel).read_text(encoding="utf-8")


def project_route(root: Path) -> str:
    src = read(root, "ui/src/lib/project-routes.ts")
    m = re.search(r'export const PROJECT_ROUTE = "([^"]+)"', src)
    if not m:
        raise SystemExit("PROJECT_ROUTE not found in ui/src/lib/project-routes.ts")
    return m.group(1)


ROUTE_RE = re.compile(
    r"<Route\s+path="
    r'(?:"(?P<lit>[^"]*)"'
    r"|\{`(?P<tpl>[^`]*)`\}"
    r"|\{(?P<ident>\w+)\})"
    r"\s+element=\{<(?P<el>\w+)(?P<rest>.*?)/>\s*\}",
    re.S,
)
NAVIGATE_TO_RE = re.compile(r'to=(?:"([^"]+)"|\{(\w+)\})')


def app_routes(root: Path, proj: str) -> list[dict]:
    """Every <Route path=... element=...> in App.tsx, in source order.

    Skips the two entries generated from LEGACY_ROUTE_MAP: those are the
    redirect table and are reported separately.
    """
    src = read(root, "ui/src/App.tsx")
    flat = re.sub(r"\s+", " ", src)
    out: list[dict] = []
    for m in ROUTE_RE.finditer(flat):
        if m.group("ident"):
            continue  # path={from}: the legacy map, handled separately
        path = m.group("lit")
        if path is None:
            path = m.group("tpl").replace("${PROJECT_ROUTE}", proj)
            if "${" in path:
                continue  # path={`${from}/*`}: the legacy map again
        entry = {"path": path, "element": m.group("el"), "redirect_to": None}
        if m.group("el") == "Navigate":
            t = NAVIGATE_TO_RE.search(m.group("rest"))
            if t:
                entry["redirect_to"] = t.group(1) or (proj if t.group(2) == "PROJECT_ROUTE" else t.group(2))
        out.append(entry)
    return out


def legacy_routes(root: Path) -> list[tuple[str, str]]:
    src = read(root, "ui/src/lib/legacy-routes.ts")
    body = src.split("LEGACY_ROUTE_MAP", 1)[1]
    body = body.split("];", 1)[0]
    return re.findall(r'\["([^"]+)",\s*"([^"]+)"\]', body)


def skip_comment(src: str, i: int) -> int:
    """Where scanning resumes after a // or /* */ comment that starts at i; i itself when none does.

    A comment can hold an apostrophe ("the dashboard's own list"), which read as
    the start of a string would run the scan past the end of the array.
    """
    if src.startswith("//", i):
        end = src.find("\n", i)
        return len(src) if end == -1 else end
    if src.startswith("/*", i):
        end = src.find("*/", i + 2)
        return len(src) if end == -1 else end + 2
    return i


def split_objects(body: str) -> list[str]:
    """Top-level {...} literals in an array body, brace counted, strings aware."""
    out, depth, start, i, n = [], 0, None, 0, len(body)
    quote = None
    while i < n:
        c = body[i]
        if quote:
            if c == "\\":
                i += 2
                continue
            if c == quote:
                quote = None
        elif skip_comment(body, i) != i:
            i = skip_comment(body, i)
            continue
        elif c in "\"'`":
            quote = c
        elif c == "{":
            if depth == 0:
                start = i
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0 and start is not None:
                out.append(body[start : i + 1])
                start = None
        i += 1
    return out


def array_body(src: str, name: str) -> str:
    start = src.index(f"export const {name}: NavNode[] = [") + len(
        f"export const {name}: NavNode[] = ["
    )
    depth, i = 1, start
    quote = None
    while i < len(src):
        c = src[i]
        if quote:
            if c == "\\":
                i += 2
                continue
            if c == quote:
                quote = None
        elif skip_comment(src, i) != i:
            i = skip_comment(src, i)
            continue
        elif c in "\"'`":
            quote = c
        elif c == "[":
            depth += 1
        elif c == "]":
            depth -= 1
            if depth == 0:
                return src[start:i]
        i += 1
    raise SystemExit(f"unterminated array {name}")


def parse_node(obj: str, proj: str) -> dict:
    head = obj.split("children:", 1)[0]
    node: dict = {
        "key": (re.search(r'key:\s*"([^"]+)"', head) or [None, None])[1],
        "label": (re.search(r'label:\s*"([^"]+)"', head) or [None, None])[1],
        "to": None,
        "gate": [],
        "hide_in_drawer": "hideInDrawer: true" in head,
        "children": [],
    }
    to = re.search(r'to:\s*(?:"([^"]+)"|PROJECT_ROUTE)', head)
    if to:
        node["to"] = to.group(1) if to.group(1) else proj
    gate = re.search(r"gate:\s*(\[[^\]]*\]|\"[^\"]+\")", head)
    if gate:
        node["gate"] = re.findall(r'"([^"]+)"', gate.group(1))
    if "children:" in obj:
        inner = obj.split("children:", 1)[1]
        inner = inner[inner.index("[") + 1 :]
        node["children"] = [parse_node(o, proj) for o in split_objects(inner)]
    return node


def nav_tree(root: Path, name: str, proj: str) -> list[dict]:
    src = read(root, "ui/src/components/nav/nav-tree.ts")
    return [parse_node(o, proj) for o in split_objects(array_body(src, name))]


# --------------------------------------------------------------------------
# Page
# --------------------------------------------------------------------------

def gate_cell(gates: list[str]) -> str:
    if not gates:
        return "none"
    return " and ".join(GATE_TEXT.get(g, f"`{g}`") for g in gates)


def desc(route: str, missing: list[str]) -> str:
    d = DESCRIPTIONS.get(route)
    if d is None:
        missing.append(route)
        return ""
    return d


def leaf_label(node: dict) -> str:
    return LEAF_LABEL_OVERRIDES.get(node["to"] or "", node["label"])


def group_label(node: dict) -> str:
    return GROUP_LABEL_OVERRIDES.get(node["label"], node["label"])


def main_menu_rows(tree: list[dict], missing: list[str]) -> list[tuple]:
    rows = []
    for node in tree:
        if node["children"]:
            for child in node["children"]:
                if not child["to"]:
                    continue
                pos = f"{group_label(node)} > {leaf_label(child)}"
                gates = list(dict.fromkeys(node["gate"] + child["gate"]))
                rows.append((child["to"], pos, gate_cell(gates), desc(child["to"], missing)))
            if node["to"]:
                shared = [c for c in node["children"] if c["to"] == node["to"]]
                if shared:
                    for i, row in enumerate(rows):
                        if row[0] == node["to"]:
                            rows[i] = (row[0], f"{group_label(node)}, and {row[1]}",
                                       row[2], row[3])
                else:
                    rows.append((node["to"], group_label(node), gate_cell(node["gate"]),
                                 desc(node["to"], missing)))
        elif node["to"]:
            rows.append((node["to"], leaf_label(node), gate_cell(node["gate"]),
                         desc(node["to"], missing)))
    return rows


def table(headers: list[str], rows: list[list[str]]) -> list[str]:
    out = ["| " + " | ".join(headers) + " |",
           "|" + "|".join("---" for _ in headers) + "|"]
    out += ["| " + " | ".join(r) + " |" for r in rows]
    return out


def build_page(root: Path, commit: str) -> tuple[str, dict]:
    proj = project_route(root)
    routes = app_routes(root, proj)
    legacy = legacy_routes(root)
    main = nav_tree(root, "MAIN_NAV", proj)
    admin = nav_tree(root, "ADMIN_NAV", proj)
    missing: list[str] = []

    declared = {r["path"] for r in routes}
    splat_for = {p[:-2]: p for p in declared if p.endswith("/*")}

    # Every route a menu row points at.
    menu_targets: set[str] = set()
    for tree in (main, admin):
        for node in tree:
            if node["to"]:
                menu_targets.add(node["to"])
            for child in node["children"]:
                if child["to"]:
                    menu_targets.add(child["to"])

    # Routes with no menu row: declared, not a menu target, not a redirect,
    # and not the splat that serves a menu target.
    unlisted = [
        r for r in routes
        if r["path"] not in menu_targets and r["element"] != "Navigate"
    ]

    main_rows = main_menu_rows(main, missing)
    main_rows.sort(key=lambda r: r[0])

    lines: list[str] = []
    a = lines.append

    a("# UI routes")
    a("")
    a("This page lists every route the web UI serves, where it sits in the menus, what hides its menu row, and which paths redirect. It is the reference behind [Your installation](../../parts/your-installation.md).")
    a("")
    a("## How to read this page")
    a("")
    a("The web UI is a single-page React application. Its route table is `ui/src/App.tsx`, and the two menus are one shared tree in `ui/src/components/nav/nav-tree.ts`.")
    a("")
    a("**Two menus.** The main menu on the left holds the work surfaces: chat, the Dashboard, Automations and Manage. The Admin menu holds everything you configure or supervise about your installation, and every route under it starts `/admin`. The main menu's Manage row is a group with no route of its own, and its Automations row is both a link and a group.")
    a("")
    a("**Gates hide menu rows, not routes.** Every route below is registered unconditionally, so a URL you have been given always resolves. A gate decides whether the menu shows the row for it. There are four:")
    a("")
    a("- `projects`: Projects is enabled on the runtime.")
    a("- `concreteProject`: one project is selected rather than All projects, or Projects is switched off entirely.")
    a("- `advanced`: the Advanced toggle on Admin > Installation > Runtime (`/admin/gateway`), held per browser in the `aa-dev-mode` cookie.")
    a("- `development`: the Development toggle on the same page, held in the `aa-development-mode` cookie. It only appears at all when the UI was built with `VITE_ENABLE_DEVELOPMENT` set to `1` or `true`, so on an ordinary installation these rows are unreachable from the menu.")
    a("")
    a("A group whose children are all gated off disappears with them. Two rows, New chat and Dashboard, are marked `hideInDrawer` and so are dropped from the mobile drawer, where the bottom bar carries them instead.")
    a("")
    a("**Project scope in the header.** The project selector in the header scopes most list pages. Two things depend on it rather than on a gate: `/project` and its tabs redirect to `/dashboard` while the scope is All projects, and so does a blank chat route, which first restores a concrete project; the sidebar's **New chat** goes to `/new-chat` instead, to ask which project. The page itself says `Projects are not available on this gateway.` when Projects is switched off.")
    a("")
    a("**Compact presentation.** A chat route also takes `?presentation=compact`, which renders that one chat with all its widgets and drops the sidebar, top bar and navigation. It is what a native Sidekick window and the browser extension's side panel load, so the chat is the real web UI rather than a second implementation. The flag works on `/chat/<agentId>` and `/chat/<sessionPath>` and is ignored everywhere else. The same URL carries `surface=sidekick-desktop` or `surface=sidekick-browser`, which the window reports through surface presence, and the environment identifiers `os`, `osVersion`, `device`, `app`, `appVersion`, `browser` and `browserVersion`, each trimmed and capped at 64 characters and never credentials. Framing is still refused unless an operator lists an origin in `ui.frameAncestors`, which applies to this route alone.")
    a("")
    a("**ID-bearing routes.** Routes are written exactly as `ui/src/App.tsx` declares them. A `:name` segment is a router parameter you replace with a real id, and a trailing `*` is a splat the page parses itself, so it covers more than one path. The two agent-facing route maps, the `web-ui-pages` and `admin-ui-pages` skills, write the same placeholders in angle brackets, as `/jobs/<jobId>`.")
    a("")
    a(f"**Labels.** Two labels here are written as they will read rather than as the code spells them today: the Admin group `Instance` is written Installation, and the Admin page labelled `Gateway` at `/admin/gateway` is written Runtime. The code still carries the older labels, and the page header on that route reads `Maintenance`.")
    a("")
    a(f"Generated from commit `{commit}` by `scripts/docs/generate-ui-routes.py`, which takes the worktree root as its one argument.")
    a("")

    a("## Main menu routes")
    a("")
    a(f"{len(main_rows)} rows. Sorted by route.")
    a("")
    lines.extend(table(["Route", "Menu", "Gate", "Page"],
                       [[f"`{r[0]}`", r[1], r[2], r[3]] for r in main_rows]))
    a("")
    if proj in splat_for:
        a(f"`{proj}` is declared as `{splat_for[proj]}`: the page reads the rest of the path itself, and each project tab is listed under Routes with no menu row.")
        a("")

    a("## Admin routes")
    a("")
    admin_count = sum(1 for n in admin if n["to"]) + sum(len([c for c in n["children"] if c["to"]]) for n in admin)
    a(f"{admin_count} rows, grouped as the Admin menu groups them. Sorted by route within each group.")
    a("")
    top = [n for n in admin if n["to"] and not n["children"]]
    if top:
        a("### Admin landing")
        a("")
        rows = [[f"`{n['to']}`", f"Admin > {leaf_label(n)}", gate_cell(n["gate"]),
                 desc(n["to"], missing)] for n in top]
        rows.sort(key=lambda r: r[0])
        lines.extend(table(["Route", "Menu", "Gate", "Page"], rows))
        a("")
    for node in admin:
        if not node["children"]:
            continue
        a(f"### {group_label(node)}")
        a("")
        rows = []
        for child in node["children"]:
            if not child["to"]:
                continue
            gates = list(dict.fromkeys(node["gate"] + child["gate"]))
            rows.append([f"`{child['to']}`",
                         f"Admin > {group_label(node)} > {leaf_label(child)}",
                         gate_cell(gates),
                         desc(child["to"], missing)])
        rows.sort(key=lambda r: r[0])
        lines.extend(table(["Route", "Menu", "Gate", "Page"], rows))
        a("")
    a("The Admin menu, the Admin overview page and the Admin search box are all rendered from the same tree, so a gated row is absent from all three at once. Vault is declared as `/admin/vault/*`; its tabs and item routes are listed under Routes with no menu row.")
    a("")

    a("## Routes with no menu row")
    a("")
    a(f"{len(unlisted)} routes. A tab below a page is a route of its own, with its own history entry, so every one of these can be linked, bookmarked and shared. Sorted by route.")
    a("")
    rows = []
    for r in sorted(unlisted, key=lambda r: r["path"]):
        p = r["path"]
        rows.append([f"`{p}`", REACHED_VIA.get(p, ""), desc(p, missing)])
    lines.extend(table(["Route", "How it is reached", "Page"], rows))
    a("")

    a("## Redirects")
    a("")
    a("A redirect replaces the history entry rather than adding one, so the Back button does not bounce between the old path and the new. Sub-paths are preserved: `/manage/vault/requests` lands on `/admin/vault/requests`, not on the Vault default tab.")
    a("")
    a(f"### Permanent map ({len(legacy)} paths)")
    a("")
    a("Declared in `ui/src/lib/legacy-routes.ts` and registered twice each, for the path itself and for everything under it. These paths are in shipped skills, in links agents have already written into transcripts, and in bookmarks, so they are kept indefinitely.")
    a("")
    lines.extend(table(["Old path", "New path"],
                       [[f"`{f}`", f"`{t}`"] for f, t in sorted(legacy)]))
    a("")
    a("### Declared elsewhere")
    a("")
    lines.extend(table(["Old path", "New path", "Declared in"],
                       [[f"`{f}`", f"`{t}`", f"`{w}`"] for f, t, w in sorted(OTHER_REDIRECTS)]))
    a("")

    a("## Related")
    a("")
    a("- [Web UI architecture](../ui/README.md)")
    a("- [Projects](../subsystems/projects.md)")
    a("- [Agents and Forge](../subsystems/agents.md)")
    a("- [Jobs and orchestration](../subsystems/jobs.md)")
    a("- [Vault](../subsystems/vault.md)")
    a("- [Configuration keys](configuration.md)")
    a("- [Your installation](../../parts/your-installation.md)")
    a("")

    stats = {
        "app_routes": len(routes),
        "main_rows": len(main_rows),
        "admin_rows": admin_count,
        "unlisted": len(unlisted),
        "legacy": len(legacy),
        "missing_descriptions": missing,
    }
    return "\n".join(lines), stats


# --------------------------------------------------------------------------
# Cross-check against the two agent-facing route maps
# --------------------------------------------------------------------------

SKILL_ROUTE_RE = re.compile(r"`(/[A-Za-z0-9_\-/<>:.*]*)`")


def normalise(route: str) -> str:
    route = route.split("?")[0].split("#")[0]
    route = re.sub(r"<[^>]+>", ":x", route)
    route = route.rstrip("/")
    return route or "/"


def pattern(route: str) -> re.Pattern:
    """A code route as a matcher: :param is one segment, trailing /* is any suffix."""
    if route.endswith("/*"):
        head, tail = route[:-2], r"(?:/.*)?"
    else:
        head, tail = route, ""
    parts = [r"[^/]+" if p.startswith(":") else re.escape(p) for p in head.split("/")]
    return re.compile("^" + "/".join(parts) + tail + "$")


def cross_check(root: Path, routes: list[dict], legacy: list[tuple[str, str]]) -> None:
    skill_routes: set[str] = set()
    for rel in ("runtime/assets/skills/web-ui-pages/SKILL.md",
                "runtime/assets/skills/admin-ui-pages/SKILL.md"):
        for m in SKILL_ROUTE_RE.finditer(read(root, rel)):
            skill_routes.add(normalise(m.group(1)))
    code = [normalise(r["path"]) for r in routes if r["path"] != "*"]
    legacy_pairs = [(normalise(f), normalise(t)) for f, t in legacy]
    legacy_pats = [(pattern(f), pattern(f + "/*")) for f, _ in legacy_pairs]
    code_pats = [(r, pattern(r)) for r in code]

    print("cross-check against web-ui-pages + admin-ui-pages", file=sys.stderr)
    print(f"  routes in code: {len(set(code))}; route-shaped strings in the skills: {len(skill_routes)}",
          file=sys.stderr)
    print("  in code, no skill row matches it:", file=sys.stderr)
    for r in sorted(set(code)):
        if not any(pattern(r).match(s) or s == r for s in skill_routes):
            print(f"    {r}", file=sys.stderr)
    print("  in the skills, matches no route and no legacy path:", file=sys.stderr)
    for s in sorted(skill_routes):
        if any(p.match(s) for _, p in code_pats):
            continue
        if any(a.match(s) or b.match(s) for a, b in legacy_pats):
            continue
        print(f"    {s}", file=sys.stderr)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("worktree", type=Path)
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument("--commit", default="28ac56937")
    args = ap.parse_args()

    root = args.worktree.resolve()
    page, stats = build_page(root, args.commit)
    out = args.out or (Path(__file__).resolve().parents[2]
                       / "docs/technical/reference/ui-routes.md")
    out.parent.mkdir(parents=True, exist_ok=True)
    with open(out, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(page)

    print(f"wrote {out}", file=sys.stderr)
    for k, v in stats.items():
        print(f"  {k}: {v}", file=sys.stderr)
    cross_check(root, app_routes(root, project_route(root)), legacy_routes(root))


if __name__ == "__main__":
    main()
