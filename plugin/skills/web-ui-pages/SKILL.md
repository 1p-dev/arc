---
name: web-ui-pages
description: Hardcoded directory of every page in the Easy web UI with its relative route, what the user does there, and the deep-link patterns (job IDs, workspace IDs, settings tabs, search scopes, etc.). Load this when the webchat agent wants to send the user to a specific page — e.g. "open the Memories page", "see this job", "jump to provider settings".
metadata:
  openclaw:
    emoji: "\U0001F9ED"
---

# UI page directory

This is the hand-maintained map of every page in the Easy web UI. When you (the agent) want to point the user at a page, **link to a route from this file**. Do not invent paths or guess sub-routes — if the page you want is not below, say so in words and ask the operator to update this skill.

Routes are **root-relative** and **must start with a leading `/`**. The webchat already lives on the same origin as the rest of the UI, so a plain markdown link to a root-relative path opens the page in-place:

```markdown
Have a look at the [Memories page](/manage/memories) — that's where saved memories live.
Your job is at [job <jobId>](/jobs/<jobId>).
```

Always use real markdown links. Never paste a bare path like `/jobs` as plain text — operators see relative paths every day and won't realise it's clickable.

> **The leading `/` is load-bearing.** `/agents/scarlett` always resolves from the site root. Drop the slash — `agents/scarlett` — and the browser treats it as document-relative and resolves it against whatever page the user is currently on: from a `/manage/…` page it silently becomes `/manage/agents/scarlett`, which 404s. Never emit a route without the leading slash.

### Webchat vs other channels

- **Webchat** (this channel): use the **relative** path verbatim — `/jobs/<id>`. The chat is on the same origin as the UI, the router resolves it.
- **Telegram / email / voice / external channels**: the message lands outside the UI, so the user needs an absolute URL. Prepend the **Public UI base URL** from the `## System paths` block in your system prompt (sourced from `OPENCLAW_PUBLIC_URL`) — e.g. `https://easy.example.com/jobs/<id>`. If `Public UI base URL` is not present in System paths, the deployment hasn't configured it; describe the page in words rather than guess a hostname.

## Top-level pages

| Route | Page | What the user does here |
|-------|------|------------------------|
| `/` | New chat | Start a fresh chat with the main agent. |
| `/chat/<agentId>` | New chat with an agent | Start a fresh (blank) chat pre-selected to a specific agent, e.g. `/chat/Example Org`. A single path segment is treated as an agent id; it does not resume any history. The default agent `main` uses the bare `/chat` (i.e. `/chat/main` canonicalises to `/chat`). |
| `/dashboard` | Dashboard | Landing dashboard: active work, recent agents and quick actions. The Agents figure in Live work opens the Active agents page. |
| `/trash` | Trash | Deleted chats across all projects or the project selected in the global header. Preview, select, restore or permanently delete one chat, a selection or a complete project group. |
| `/chat/<sessionPath>` | Open chat | Re-open a specific chat session. `sessionPath` is the sessionKey with `:` replaced by `/` (e.g. sessionKey `agent:main:abcd1234` → `/chat/agent/main/abcd1234`). Session paths always start with `agent/` and have ≥3 segments, so they never collide with the single-segment `/chat/<agentId>` form above. |
| `/agents` | Agents | Browse the selected project's agents using non-empty tag tabs whose counts follow the same scope. Overflow tabs move into the **...** menu. **All projects** is off by default on the right of the first row; the title sits below. Click an agent to open its detail. |
| `/agents/tag/<tag>` | Agents: one tag | A tag filter is a route, so each tab is linkable and Back returns to the previous tag. Nested under `/tag/` because `/agents/<name>` is an agent's detail page. A tag that empties under the current scope redirects to `/agents`. Keep `?scope=all` on it. |
| `/agents?scope=all` | Agents: all projects | Browse every default and forged agent with global tag counts and **All projects** selected. **New agent** still inherits the project selected in the global header. |
| `/agents/all` | All agents (site-wide instructions) | View and edit `ALL-AGENTS.md`, the instructions loaded for every agent on this site, ahead of the project file and each agent's own `AGENTS.md`. Reached from **All agents** in the gallery's page header. The static `all` segment is matched before `/agents/<name>`, so it is never an agent id. |
| `/agents/new` | Agent Forge | Create a new agent (name, avatar, role, tool profile, initial skills). |
| `/agents/<name>` | Agent detail (default tab: Info) | Profile, settings, history for one agent. |
| `/agents/<name>/<tab>` | Agent detail tab | Tabs are: `info`, `skills`, `workspace`, `task`, `projects`, `advanced`. Projects adds or removes an ordinary agent from projects. There is no Chat tab -- an old `/agents/<name>/chat` link redirects to the chat surface; to open a chat with the agent use `/chat/<agentId>`. |
| `/automations` | Automations hub | One overview of active + recent automations — jobs, flows, and scheduled tasks together — for the project selected in the global header. **All projects** sits on the right of the first submenu row, above the title, and adds `scope=all`; tabs preserve it. Each card links into the specific run/flow/job. |
| `/automations?scope=all` | Automations hub: all projects | The global feed, with **All projects** selected in the first submenu row above the title. Each feed tab is its own route: `/automations/active`, `/automations/completed`, `/automations/failed` (`/automations` is Overview); keep `?scope=all` on them. The old `?tab=<key>` form redirects. |
| `/project` | Manage Project: Overview | Overview of the **currently selected** project: edit its name, description and avatar; review recent chats, metrics, and membership counts. A project groups its own agents, workspaces, memory systems, jobs, flows, scheduled tasks, contacts and chats, and the selected project scopes the whole app. No per-project URL and no all-projects list page: switch, pin, or create projects from the dark project-name selector in the header. The adjacent project avatar opens `/dashboard`. Feature-gated: only present when projects are enabled. |
| `/project/agents` | Manage Project: Agents | Add or remove ordinary agents from the selected project. Adding one also brings its primary Memory Space and canonical Workspace. Required `main` and System agents remain locked. |
| `/project/automations` | Manage Project: Automations Jobs | Search and bulk-move Jobs into the selected project. Jobs belong to one project at a time. |
| `/project/automations/flows` | Manage Project: Automations Flows | Add or remove Flows for the selected project. |
| `/project/automations/scheduled-tasks` | Manage Project: Automations Scheduled Tasks | Search and bulk-move Scheduled Tasks into the selected project. Scheduled Tasks belong to one project at a time. |
| `/project/manage` | Manage Project: Resources Contact Lists | Add or remove Contact Lists for the selected project. |
| `/project/manage/skills` | Manage Project: Skills | The project's own skills library: browse, search, and preview its skills; set each searchable skill's visibility (Always loaded / Hinted / Searchable — routed children stay routed-only); create, import, or edit through the assistant; remove to recoverable trash. Project skills override same-named shared skills inside the project; `/admin/skills` remains the shared catalogue. |
| `/project/knowledge` | Manage Project: Knowledge Memory Spaces | Connect shared Memory Spaces to the selected project as `use` or `manage`. Agent-owned Memory Spaces follow their agent. |
| `/project/knowledge/workspaces` | Manage Project: Knowledge Workspaces | Connect standalone Workspaces to the selected project as `use` or `manage`. Agent-owned and Memory-Space-owned Workspaces follow their owner. |
| `/project/knowledge/fold-sources` | Manage Project: Knowledge Fold Sources | Manage manually added standalone Fold sources for the selected project. |
| `/project/instructions` | Manage Project: Instructions | View and edit `PROJECT-AGENTS.md`, the instructions loaded for every agent and chat in the selected project. |
| `/project/advanced` | Manage Project: Advanced | Review the impact of deleting the selected project, choose a migration destination, and start the logged, confirmation-gated assistant deletion process. |
| `/jobs` | Jobs list | Browse jobs in the project selected in the global header. Filters, search and empty states use that scope. |
| `/jobs?scope=all` | Jobs list: all projects | Browse every project's jobs with **All projects** selected on the right of the first submenu row above the title. Each view is its own route: `/jobs/view/active`, `/jobs/view/needs-input`, `/jobs/view/paused`, `/jobs/view/completed`, `/jobs/view/failed`, `/jobs/view/cancelled`, `/jobs/view/archived` (`/jobs` is All). Preserve `scope=all` as a query on those paths; global header activity links use `/jobs/view/active?scope=all`. The old `/jobs?view=<key>` form redirects. |
| `/jobs/<jobId>` | Job detail | Team, tasks, plan, files, messages, activity for one job. Default tab: Team. |
| `/jobs/<jobId>/<tab>` | Job detail tab | Tab segment is one of `team` (default), `tasks`, `plan`, `files`, `messages`, `activity`. Lowercase path segments, not querystring. |
| `/jobs/<jobId>/team/<taskId>` | Team tab deep link (by task) | Land on the Team tab with a worker session for `<taskId>` selected. The panel switches to the run that owns the task and picks the most recent session for it. Use this when you have a taskId and want "the session for this task". |
| `/jobs/<jobId>/team/<taskId>/<sessionId>` | Team tab deep link (exact session) | Same as above but selects one specific session. `<sessionId>` is the trailing UUID of the worker's sessionKey (the part after the last `:`). Needed because one task can have several sessions — a coordinator that re-spawns a worker it thinks stalled links multiple sessions to the same task. The UI mints this form when the operator clicks a sibling session so reload / share lands on exactly that conversation. |
| `/activity` | Messages | Cross-job activity feed — operator inbox and agent-to-agent traffic. |
| `/admin/skills` | Skills | Skill catalogue. Browse, search, enable / configure. To reference one skill, name it in `code` and link this catalogue. |
| `/search` | Search | Cross-index search (jobs, agents, sessions, files). Chats hidden from the sidebar remain searchable; open one and use **Unhide** in its chat actions to return it to the sidebar. |
| `/search?scope=<scope>` | Search scoped | Scopes: `all`, `jobs`, `agents`, `sessions`, `files`. Use `sessions` to narrow recovery of a chat hidden from the sidebar. Add `&pinned=1` on `sessions` to see only pinned chats. |
| `/admin/usage` | Usage | Token / cost usage by provider, agent, session. Time-range filter. |
| `/voice` | Voice | Standalone voice-chat page (dev-mode). |

## Workspaces

| Route | Page | What the user does here |
|-------|------|------------------------|
| `/workspaces` | Workspaces list (the **Files** menu row) | All workspaces. Create, delete, pin, and **Connect storage** for a cloud drive (OneDrive, Box, SharePoint, Google Drive, Dropbox, WebDAV, S3, SFTP). |
| `/workspaces/<type>` | Workspaces: one type | The type filter is a route: `/workspaces/manual`, `/workspaces/agent`, `/workspaces/job` (`/workspaces` is All). These four are matched before `/workspaces/<workspaceId>`, so a workspace can never be named over them. |
| `/workspaces/<workspaceId>` | Workspace: Files | One workspace's default Files tab: browse, preview, search, upload, download and edit. A `?path=<dir>` deep-link opens a directory; add `&file=<workspace-relative-path>` to preview a file and optional `&line=<start>-<end>` to reveal a line range. |
| `/workspaces/<workspaceId>?tab=cloud` | Workspace: Cloud sync | Connected cloud folders, direction, last result, live progress, sync, full resync and detach. |
| `/workspaces/<workspaceId>?tab=knowledge` | Workspace: Knowledge | Inspect the Fold source over this Workspace and follow its identity to the global Fold page. |
| `/workspaces/<workspaceId>?tab=projects` | Workspace: Projects | Connect this standalone Workspace to projects as Use or Use and update. Present only when Projects is enabled. |

> For linking to a file **inside** a workspace, do not build a `/workspaces/<id>/<path>` URL — use a `workspace://` link instead (see `channel-webchat`). The `/workspaces/<id>` route opens the browser at the workspace root.

## Manage

| Route | Page | What the user does here |
|-------|------|------------------------|
| `/manage/active-agents/by-project` | Active agents | Live agent conversations in the project selected in the global header. Filter by project, agent or sort order; open a chat or stop its active run without deleting it. |
| `/manage/active-agents/by-project?scope=all` | Active agents: all projects | The grouped global live view with **All projects** selected in the first action row above the title. Preserve `agent` and `sort` query parameters when narrowing or sharing it. |
| `/manage/active-agents/by-project/<projectId>` | Active agents in one project | The same live list narrowed to one exact project. Add `?agent=<agentId>` to narrow to one active agent, and `?sort=oldest` for longest-running first. Use a real project ID, not its name. |
| `/manage/flows` | Flows | Flow library for the project selected in the global header. **All projects** on the right of the first submenu row broadens project-aware Library and Runs data; the title renders below. |
| `/manage/flows?scope=all` | Flows: all projects | Global Flow library with **All projects** selected; the query is preserved through tabs and provider deep links. |
| `/manage/flows/library` | Flow library | Saved Flowdown artifacts in the selected project. |
| `/manage/flows/runs` | Flow runs | Run history for the selected project. Add `?scope=all` for global history. |
| `/manage/flows/providers` | Flow providers | Shared instance-level provider configuration for flows; this tab says it is shared and has no project switch. |
| `/manage/flows/configs` | Flow configs | Shared instance-level flow and provider config files; this tab says it is shared and has no project switch. |
| `/manage/flows/<runId>` | Flow run detail | Live visualiser + run metadata, inputs, result, event log. |
| `/manage/memories` | Memories | Saved long-term memories — browse, edit, delete. |
| `/manage/memories/<slug>` | Memory Space | Opens one Space on its Readme tab. Its tabs are Readme, Read, Write, Files, Fold, Access, Sleep and, when enabled, Projects. Prefer this route when you know which Space the operator wants. |
| `/manage/memories/<slug>/fold` | Memory Space: Fold | The Space's Fold health, indexed contents, memory count, skipped-file count with reasons, token usage, search with file-line links, pause or resume, **Index changes**, and confirmed full re-index. |
| `/admin/alerts` | Alerts | Alert rules. Each tab is a route: `/admin/alerts/channels` and `/admin/alerts/history` (`/admin/alerts` is Routing). |
| `/manage/contacts` | Contacts | Contacts directory. |
| `/admin/webhooks` | Webhooks | Inbound webhook endpoints. |
| `/admin/endpoints` | LLM Endpoints | One OpenAI-compatible endpoint for calling every Easy model from external apps, with a copy button and quickstart snippet, plus the tenant API-key table — create keys with optional expiry (the full key is shown once at creation) and revoke them. |
| `/admin/channels` | Messaging (labelled **Communications** in the sidebar) | Every registered messaging and email connection, including installed extension channels. Connect, disconnect, test and inspect live status. |
| `/admin/vault` | Vault | Redirects to the canonical Items tab at `/admin/vault/items`, or to Requests when a `?request=<id>` notification deep-link is present. |
| `/admin/vault/items` | Vault: Items | Search and manage encrypted API keys, private keys, passwords, bundles and secure notes. Stored values are never displayed. Add `?query=<text>` to run the inventory search. |
| `/admin/vault/requests` | Vault: Requests | Pending operator sharing decisions. Add `?request=<id>` to highlight one request. |
| `/admin/vault/activity` | Vault: Activity | Append-only sharing history and redacted audit records. |
| `/admin/vault/<itemId>` | Vault item: Overview | The canonical Overview route for one secure item's safe metadata, sharing and assigned access; stored values remain hidden. |
| `/admin/vault/<itemId>/overview` | Vault item: Overview alias | Accepted explicit form of the same Overview surface. Prefer the shorter canonical route when creating a link. |
| `/admin/vault/<itemId>/requests` | Vault item: Requests | Pending decisions for one item. Add `?request=<id>` to highlight one request. |
| `/admin/vault/<itemId>/activity` | Vault item: Activity | Sharing history and redacted audit records for one item. |
| `/admin/resources` | Resources | Read-only live resource monitor — memory used vs the machine's limit, CPU, a storage breakdown per mount, pressure state and history, managed browser sessions/processes with their combined private memory and recent automatic releases, and the top individual processes. Where to send the user when they ask "is my machine overloaded?" or an agent reports memory pressure. |
| `/admin/resources#memory` | Resources: Memory | Live working-set memory against the machine limit and its history graph. |
| `/admin/resources#cpu` | Resources: CPU | Live CPU use, its effective core allowance, usage history and throttling history. |
| `/admin/resources#disk` | Resources: Storage | Watched mounts, free space, pressure, and a segmented bar per mount showing what is filling it, including a System share for everything outside Easy's own folders. |
| `/admin/resources#browser-processes` | Resources: Browser | Easy-owned browser sessions and processes, their combined private memory, current idle/activity state and recent automatic releases. |
| `/admin/resources#top-processes` | Resources: Top processes | The largest individual processes by current memory, plus Easy's own runtime split. This ranking is not a safe process-memory total. |
| `/admin/engram` | Engram Overview | Global Memory Space sleep status, active and queued runs, failure streak and manual queue actions. |
| `/admin/engram/history` | Engram History | Durable sleep-run history with verified outcomes, progress and recorded errors. |
| `/admin/engram/settings` | Engram Settings | Concurrency, schedules, health checks, capacity pauses, per-Memory-Space thresholds and operator-only safety recovery. |
| `/cron` | Scheduled Jobs | Scheduled jobs, timers, run history and read-only flow triggers in the project selected in the global header. Create, edit, run now or delete ordinary jobs; timer rows show callback progress and are not editable or cloneable here. |
| `/cron?scope=all` | Scheduled Jobs: all projects | The global list and history with **All projects** selected in the first action row above the title; flow-trigger links preserve the same scope. |
| `/cron/<jobId>` | Scheduled job run history | Opens one scheduled job to its run history — past fires with their outcome. |
| `/cron/<jobId>/<runTs>` | Scheduled job run | Links straight to one specific past run of that job. |

## Admin

| Route | Page | What the user does here |
|-------|------|------------------------|
| `/admin/devices` | Devices | Paired devices — pair a new one or revoke access. |
| `/admin/backups` | Backups | Project-aware export/import workbench for project bundles or selected resources, with dependency planning, project and Fold-source connection mapping, merge-by-default apply and an audit log. |
| `/admin/backups/<tab>` | Backups tab | Each tab is a route: `agents`, `skills`, `flows-jobs`, `workspaces`, `memory-spaces`, `scheduled-tasks`, `contacts`, `imports`, `audit` (`/admin/backups` is Project Bundle). |
| `/admin/fold` | Fold | Global overview of all accessible Fold items: health, indexed contents, memory counts, skipped-file counts, token usage, search, pause or resume, and indexing controls. |
| `/admin/fold?project=<canonical-id>` | Fold: one item | Opens the same global page focused on the item with this canonical Fold project ID. Use a real ID returned by the `fold_status` tool. |
| `/admin/observe` | Observe | Read-only LLM trace viewer — per agent turn, the system prompt, last user turn, tools loaded, and token counts (development-mode). |
| `/admin/observe/conversations` | Observe: Conversations | Conversation-level diagnostics view inside Observe (development-mode). |
| `/debug/sessions` | Sessions | Raw session browser — transcripts, metadata, token counts (dev-mode). |
| `/admin/logs` | System Logs | Live-tailing log viewer (dev-mode). |
| `/test-voice` | Test Voice | Voice diagnostics. |

## Admin pages

`/admin` is the Admin landing page. Every page below is its own route, and the Agent Models sub-tabs are routes too, so a link opens exactly the view you meant.

The old `/settings/*`, `/manage/*` and bare `/skills`, `/usage`, `/devices`, `/backups`, `/debug/logs` paths all redirect permanently into these, keeping their sub-path. Link the `/admin/*` form.

| Route | Page |
|-------|-----|
| `/admin/branding` | Branding — the instance name, display logo, app icon and colours: what everyone sees. |
| `/admin/user` | User — the operator's own name, role and picture, plus the browser-local light/dark theme. Was `/admin/branding/user`, which still redirects here. |
| `/admin/providers` | Providers — connect LLM providers (OAuth / API keys); drag cards to set the provider ORDER (drives the implicit default); each card shows its default model + masked account. |
| `/admin/models` | Agent Models → Default — the catch-all model chain (primary + fallbacks) agents run on. Tab is labelled **Agent Models**. Edits AUTO-SAVE (no Apply button). With no chain set, a read-only panel shows the implicit default ("first provider, first model") that will run. |
| `/admin/models/effort` | Agent Models → Effort — instance-wide global and per-model thinking defaults. Changes apply immediately; an explicit chat effort setting still wins. |
| `/admin/models/routing` | Agent Models → Advanced Routing — first-match rules picked from human scenarios (Coordinator, Job workers, Voice calls, Telegram, ...) or advanced conditions (agent/surface/task/...); rules auto-save; non-agentic chains get a red warning banner. |
| `/admin/models/simulate` | Agent Models → Simulate — try a context, see which rule matches and which models run. |
| `/admin/images` | Image Models — the model used for image generation (the `image_generate` tool). Separate from the Agent Models chain. |
| `/admin/voice` | Voice — ElevenLabs health, per-agent voice config. |
| `/admin/development-testing` | Development Testing — disk-health simulation for exercising the low-disk safeguard (development builds only). |
| `/admin/search` | Search — Session Index config, reindex. |
| `/admin/gateway` | Gateway — connection details, session key, language, live status, the Advanced/Development toggles, Flush Caches, Restart Gateway, and component versions. |

## Deep-link patterns — quick reference

Common ID-bearing routes the agent will want to build on the fly. Substitute the placeholder with a real ID returned from a tool call (don't invent IDs):

- **Job** — `/jobs/<jobId>` · with tab `/jobs/<jobId>/plan` · worker session `/jobs/<jobId>/team/<taskId>` (exact session: append `/<sessionId>`)
- **Agent** — `/agents/<name>` · with tab `/agents/<name>/skills`
- **Workspace** — `/workspaces/<workspaceId>` (browser); files inside use `workspace://<workspaceId>/<path>` instead
- **Flow run** — `/manage/flows/<runId>`
- **Scheduled job** — `/cron/<jobId>` (opens its run history); one specific run `/cron/<jobId>/<runTs>`
- **Memory system** — `/manage/memories/<slug>` (opens one system directly; use the `slug` from the `memory_system_list` tool, not the title) · its Fold tab `/manage/memories/<slug>/fold`
- **Fold** — `/admin/fold` · one canonical Fold item `/admin/fold?project=<canonical-id>` using an ID from the `fold_status` tool
- **Resources** — `/admin/resources` · Memory `/admin/resources#memory` · CPU `/admin/resources#cpu` · Storage `/admin/resources#disk` · Browser `/admin/resources#browser-processes` · Top processes `/admin/resources#top-processes`
- **Project** — Agents `/project/agents` · Automations `/project/automations` · Knowledge `/project/knowledge` (Memory Spaces), `/project/knowledge/workspaces`, `/project/knowledge/fold-sources`
- **Active conversations**: selected project `/manage/active-agents/by-project` · all projects `/manage/active-agents/by-project?scope=all` · one exact project `/manage/active-agents/by-project/<projectId>` · one agent add `?agent=<agentId>`
- **New chat with an agent** — `/chat/<agentId>` (blank chat, agent pre-selected; single segment)
- **Chat session** — `/chat/<sessionPath>` where `sessionPath = sessionKey.replace(/:/g, "/")` (starts `agent/…`, ≥3 segments)
- **Search scoped** — `/search?scope=sessions&pinned=1`
- **Admin page** — `/admin/<page>` (see the Admin table above); the Agent Models sub-tabs are `/admin/models`, `/admin/models/effort`, `/admin/models/routing`, `/admin/models/simulate`

## Rules

- **Always link, never bare paths.** `[Memories](/manage/memories)` not `/manage/memories`.
- **Root-relative paths only — always lead with `/`.** No absolute URLs, no host names (webchat) — the UI handles routing. A slash-less path (`agents/x`) resolves against the user's current page, not the root, so on a `/manage/*` page it silently becomes `/manage/agents/x` and breaks.
- **Use real IDs.** If you don't have the jobId / workspaceId / runId from a tool call, describe the page in words (e.g. "open the Jobs page and pick the one called 'X'") instead of inventing an ID.
- **Job tabs are path segments, not query params** — `/jobs/<id>/team`, not `/jobs/<id>?tab=team`. Use the lowercase tab values shown in the tables above. (Other query params like `/search?scope=…` are still case-sensitive.)
- **If a page isn't listed**, it isn't part of the maintained directory. Tell the operator and offer to add it rather than guessing.
