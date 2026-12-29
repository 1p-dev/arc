---
name: web-ui-pages
tags: [ui, pages, routes, links, deep-link, navigate, webchat, memories, jobs, workspaces, directory, jump]
description: "Directory of the Arc web UI: each page's root-relative route, what the user does there, and the deep-link patterns for jobs, workspaces, chats and search scopes, including the Admin settings pages. Load when you want to send the user a link to a specific page, job, chat or setting; what the assistant covers on a page is `ui-assistant-sitemap`."
metadata:
  player-one:
    emoji: "\U0001F9ED"
---

# UI page directory

This is the hand-maintained map of every page in the Arc web UI. When you (the agent) want to point the user at a page, **link to a route from this file**. Do not invent paths or guess sub-routes — if the page you want is not below, say so in words and ask the operator to update this skill.

Routes are **root-relative** and **must start with a leading `/`**. The webchat already lives on the same origin as the rest of the UI, so a plain markdown link to a root-relative path opens the page in-place:

```markdown
Have a look at the [Memories page](/manage/memories) — that's where saved memories live.
Your job is at [job <jobId>](/jobs/<jobId>).
```

Always use real markdown links. Never paste a bare path like `/jobs` as plain text — operators see relative paths every day and won't realise it's clickable.

> **The leading `/` is load-bearing.** `/agents/scarlett` always resolves from the site root. Drop the slash — `agents/scarlett` — and the browser treats it as document-relative and resolves it against whatever page the user is currently on: from a `/manage/…` page it silently becomes `/manage/agents/scarlett`, which 404s. Never emit a route without the leading slash.

### Webchat vs other channels

- **Webchat** (this channel): use the **relative** path verbatim — `/jobs/<id>`. The chat is on the same origin as the UI, the router resolves it.
- **Telegram / email / voice / external channels**: the message lands outside the UI, so the user needs an absolute URL. Prepend the **Public UI base URL** from the `## System paths` block in your system prompt (sourced from `PLAYER_ONE_PUBLIC_URL`) — e.g. `https://player-one.example.com/jobs/<id>`. If `Public UI base URL` is not present in System paths, the deployment hasn't configured it; describe the page in words rather than guess a hostname.

## Top-level pages

| Route | Page | What the user does here |
|-------|------|------------------------|
| `/` | New chat | Start a fresh chat with the main agent. Navigating here in **All projects** restores the last valid concrete project or Default Project first. |
| `/new-chat` | Choose a project for a new chat | Where **New chat** goes when **All projects** is chosen by hand: the projects to pick from, and New project. Picking one switches the sidebar to it and opens a blank chat there. Link it when the operator in All projects wants a new chat in a project they have not named. |
| `/chat/<agentId>` | New chat with an agent | Start a fresh (blank) chat pre-selected to a specific agent, e.g. `/chat/support-agent`. A single path segment is treated as an agent id; it does not resume any history. The default agent `main` uses the bare `/chat` (i.e. `/chat/main` canonicalises to `/chat`). In **All projects**, this blank route restores a concrete project before rendering. |
| `/sidekick`, `/sidekick/<agentId>`, `/sidekick/<agentId>/<sessionId>` | Sidekick panel | The side panel the Sidekick app shows on a paired computer: the last-used agent, one agent's chats, or one chat. Made for the app's own web view and reached nowhere else in the site; never link to it, since a link from the panel opens in the person's browser and `/chat/...` is the same chat there. |
| `/sidekick/view` | Sidekick preview | The window the panel opens for an image, a PDF or a file: the site's viewer with Download and Open in browser. Opened by the panel, never linked. |
| `/inbox`, `/inbox/history`, `/inbox/others`, `/inbox/<entryId>` | Inbox | Everything that needs the operator and what happened to them: Needs you, then Updates; History; Waiting on others; one entry. It follows the global project dropdown. The corner's Inbox icon opens the same Inbox as a panel (the `ui-header` skill). |
| `/dashboard` | Dashboard | Landing dashboard: status cards, health warnings, and one list of work: running now on top, the last 24 hours below. Its Status and Kind dropdowns are in the URL: `/dashboard?status=active`, `?status=completed`, `?status=failed`, `?kind=agent`, `job`, `flow` or `cron`. The Agents figure in Live work opens the Active agents page. Its ribbon menu holds Flows (with the running-flows count), Jobs, Scheduled and Active agents. |
| `/trash` | Trash | Deleted chats follow the global project dropdown: one project when concrete, or grouped across projects in **All projects**. Preview, select, restore or permanently delete one chat, a selection or a complete project group. |
| `/apps` | Apps | Every Arc app in one list (Manage > Apps): Arc's own and the project's, each with where it comes from. An app that opens as a page, Arc's own or the project's, has **Open** and an **On the menu** switch, which adds or removes it on the ribbon. Its **Pages** tab (`/apps/pages`) manages configurable pages. A project's app opens in its own project, with no approval step. The `arc-apps` skill has the rest. |
| `/apps/window/arc/<name>` | An Arc app in a window of its own | Where an app's tab pops out to: the app alone, with no menu or sidebar, live, in a browser window the person can move to any screen. The project it opens in comes from the chat the tab sat beside. The `arc-apps` skill has the rest. |
| `/apps/arc/<name>` | An Arc app as a page | One of Arc's own apps, opened from its ribbon entry when added as a Page or from **Open** on Apps. The page's query goes on to the app: `/apps/arc/arc-live?chat=<sessionKey>` shows the live arc of that chat's arc (any chat in it), and `/apps/arc/arc-live` alone the arc that wrote last. Only the operator opens an app, so link it rather than opening it; the `arc-apps` skill has the rest. |
| `/pages/<pageId>` | Custom page | Configurable page (one app or tabs; `/pages/<pageId>/<itemId>` for a tab) created on `/apps/pages` or `+` on the ribbon. |
| `/chat/<sessionPath>` | Open chat | Re-open a specific chat session. `sessionPath` is the sessionKey with `:` replaced by `/` (e.g. sessionKey `agent:main:abcd1234` → `/chat/agent/main/abcd1234`). Session paths always start with `agent/` and have ≥3 segments, so they never collide with the single-segment `/chat/<agentId>` form above. Existing sessions remain reachable and preserve **All projects**. |
| `/agents` | Agents | Browse agents using non-empty tag tabs whose cards and counts follow the global project dropdown. Overflow tabs move into the **...** menu. **New agent** requires a concrete project. |
| `/agents/tag/<tag>` | Agents: one tag | A tag filter is a route, so each tab is linkable and Back returns to the previous tag. Nested under `/tag/` because `/agents/<name>` is an agent's detail page. A tag that empties under the current scope redirects to `/agents`. |
| `/agents?scope=all` | Agents: legacy global seed | Seeds **All projects** in the global dropdown, then browses every default and forged agent with global tag counts. The dropdown remains the authority after arrival. |
| `/agents/all` | All agents (site-wide instructions) | View and edit `ALL-AGENTS.md`, the instructions loaded for every agent on this site, ahead of the project file and each agent's own `AGENTS.md`, and, in a section below, `HARNESS-AGENTS.md`: the practices every harness agent is handed. Reached from **All agents** in the gallery's **...** menu. The static `all` segment is matched before `/agents/<name>`, so it is never an agent id. |
| `/agents` (the **New agent** button) | Agent Forge | The New agent button on the gallery starts a forge chat with the template gallery beside it. There is no `/agents/new` route; never link one. |
| `/agents/<name>` | Agent detail (default tab: Info) | Profile and settings. Its chats are not here: opening the agent scopes the sidebar's chat list to it. |
| `/agents/<name>/<tab>` | Agent detail tab | Tabs are: `info` (labelled with the agent's name), `workspace`, `skills`, `settings`, `projects`, `advanced`. Projects adds or removes an ordinary agent from projects. Info, Skills, Settings and Advanced take a section segment: `/agents/<name>/info/instructions` or `/info/strengths` (`/info` is Role), `/agents/<name>/skills/import` (`/skills` is Select), `/agents/<name>/settings/<section>` with `models` (its model route and its **Default account pool**), `voice` or `memory` (`/settings` is Permissions, what the agent may run), and `/agents/<name>/advanced/<section>` with `prompt` or `dangerous` (`/advanced` is Tools). A harness agent's page (an agent whose chats run on a coding harness) has no `skills` tab: its `/settings` is Model (with its **Account pool**, unless the harness uses its own sign-in), beside `/settings/computer` and `/settings/memory` (no `permissions` or `voice`), and its `/advanced` is its MCP servers, with `dangerous` and no `prompt`. Older links (`/advanced/permissions`, `/advanced/voice`, `/skills/strengths`, `/info/agents`) still open the right place. There is no Chat tab -- an old `/agents/<name>/chat` link redirects to the chat surface; to open a chat with the agent use `/chat/<agentId>`. |
| `/manage/teams` | Teams | Named groups of agents, each with a role: one row a team in the selected project (every team in **All projects**), with its member count and a warning when members are not in the project. **New team** opens a sheet and needs a project chosen; a row opens its team, and its menu has **Delete team**. A **Teams** row in the Manage menu, right after Agents. |
| `/manage/teams/<teamId>` | Team | One team's first tab, labelled with the team's name: the team with **Edit team**, its description and projects, then its members as rows with **Add member**, beside the team view: the managers above a dividing line and the workers stacked in groups by role. A row or a member in the view opens the member's sheet, written on **Save**. |
| `/manage/teams/<teamId>/<tab>` | Team tab | The one other tab is `projects`, when Projects is on (the projects the team is in). Any other segment, `members` included, opens the team's first tab. |
| `/project` | Manage Project: Overview | Overview of the currently selected concrete project: edit its name, description and avatar; review recent chats, metrics, and membership counts. No per-project URL and no all-projects list page: switch, pin, or create projects from the sidebar's project row. Hidden in **All projects**; direct `/project/*` navigation returns to the Dashboard. Feature-gated: only present when Projects is enabled. |
| `/project/agents` | Manage Project: Agents | Add or remove ordinary agents from the selected project. Adding one also brings its primary Memory Space and canonical Workspace. Required `main` and System agents remain locked. |
| `/project/automations` | Manage Project: Automations Jobs | Search and bulk-move Jobs into the selected project. Jobs belong to one project at a time. |
| `/project/automations/flows` | Manage Project: Automations Flows | Add or remove Flows for the selected project. |
| `/project/automations/scheduled-tasks` | Manage Project: Automations Scheduled Tasks | Search and bulk-move Scheduled Tasks into the selected project. Scheduled Tasks belong to one project at a time. |
| `/project/manage` | Manage Project: Resources Contact Lists | Add or remove Contact Lists for the selected project. |
| `/project/manage/team` | Manage Project: Resources Teams | Add or remove Teams for the selected project. A team may be in several projects, and its members need not be in this one. |
| `/project/manage/skills` | Manage Project: Skills | The project's own skills library: browse, search, and preview its skills; set each searchable skill's visibility (Always loaded / Hinted / Searchable — routed children stay routed-only); create, import, or edit through the assistant; remove to recoverable trash. Project skills override same-named shared skills inside the project; `/admin/skills` remains the shared catalogue. |
| `/project/knowledge` | Manage Project: Knowledge Memory Spaces | Connect shared Memory Spaces to the selected project as `use` or `manage`. Agent-owned Memory Spaces follow their agent. |
| `/project/knowledge/workspaces` | Manage Project: Knowledge Workspaces | Connect standalone Workspaces to the selected project as `use` or `manage`. Agent-owned and Memory-Space-owned Workspaces follow their owner. |
| `/project/knowledge/fold-sources` | Manage Project: Knowledge Fold Sources | Manage manually added standalone Fold sources for the selected project. |
| `/project/instructions` | Manage Project: Instructions | View and edit `PROJECT-AGENTS.md`, the instructions loaded for every agent and chat in the selected project. |
| `/project/advanced` | Manage Project: Advanced | The project's **Account pools** card (default and allowed pools). Review the impact of deleting the selected project, choose a migration destination, and start the logged, confirmation-gated assistant deletion process. |
| `/activity` | Activity (redirect) | Redirects to Live arc's Activity tab (`/apps/arc/arc-live?tab=activity`): the project-scoped plain activity feed of agents' main work. Link `/apps/arc/arc-live?tab=activity` directly. |
| `/admin/skills` | Skills | Skill catalogue. Browse, search and preview; there is no per-skill enable control. To reference one skill, name it in `code` and link this catalogue. |
| `/search` | Search | Cross-index search (jobs, agents, sessions, files) in the global project scope. Chats hidden from the sidebar remain searchable; open one and use **Unhide** in its chat actions to return it to the sidebar. The legacy `projects=all` parameter seeds **All projects**. |
| `/search?scope=<scope>` | Search result type | Here `scope` means result type, not project scope: `all`, `jobs`, `agents`, `sessions`, or `files`. Use `sessions` to narrow recovery of a chat hidden from the sidebar. Add `&pinned=1` on `sessions` to see only pinned chats, `&unread=1` for unread ones, and `&agent=<agentId>` to narrow the Chats mode to one agent. `q=<text>` runs the search on arrival, so `/search?q=invoice&scope=sessions` opens with results. |
| `/admin/usage` | Usage: Overview | Token and cost totals, over-time chart, breakdowns by model and by agent. Rolling windows: Today, last 7 / 30 / 90 days, all time. |
| `/admin/usage/calls` | Usage: API calls | One row per call external apps made through the LLM endpoints: model, prompt size and excerpt, tokens, cost, duration, outcome. Filter by key, model or outcome. |
| `/admin/voice-harness` | Voice Harness | Standalone voice-chat page for voice-only interaction and diagnostics (Advanced). `/voice` redirects here; link this form. |

## Dashboard menu

**Dashboard** on the ribbon opens `/dashboard`, and its menu holds these four pages in order: Flows, Jobs, Scheduled and Active agents (Flows and Active agents keep `/manage/` paths).

| Route | Page | What the user does here |
|-------|------|------------------------|
| `/automations` | Retired Active page | Redirects to `/dashboard`; `/automations/active`, `/automations/completed` and `/automations/failed` open the dashboard's list with that status filter. Link to the dashboard instead. |
| `/manage/flows` | Flows | Every flow in the global project scope, grouped Needs attention (last run failed, waiting for a reply, can't be read, trigger error), Running now, Ready, Not accepted yet and Off, each row with what starts it and a bar of its recent runs; Run, Edit and a menu on each row. Status and Trigger dropdowns live in the URL (`?status=all|attention|running|ready|unaccepted|off`, `?trigger=all|schedule|event|webhook|poller|manual`). Disable all triggers is in the list's ... menu. |
| `/manage/flows?scope=all` | Flows: legacy global seed | Seeds **All projects** in the global dropdown for project-aware Library and Runs. |
| `/manage/flows/library` | Flow library | The same list as `/manage/flows`. The old link to one flow, `/manage/flows/library?flow=<name>&ws=<workspaceId>`, redirects to that flow's page. |
| `/manage/flows/runs` | Flow runs | Every run in the global project scope, live ones first, with a Status dropdown (`?status=all|active|completed|failed`); a live run's stop button asks before cancelling. |
| `/manage/flows/providers` | Flow providers | Shared instance-level provider configuration for flows; deliberately scope-free. |
| `/manage/flows/configs` | Flow configs | Shared instance-level flow and provider config files; deliberately scope-free. |
| `/manage/flows/flow/<workspaceId>/<flowName>` | A flow's page | One flow: what needs attention, last run, recent runs, next run, build; its triggers (on/off, test fire), accepted build and acceptance tests, inputs a run asks for, latest runs. Run, Edit and Show in Files. URL-encode the flow name. |
| `/manage/flows/flow/<workspaceId>/<flowName>/<tab>` | A flow's page: tab | Tab segment is one of `runs` (every run of this flow), `definition` (steps, lint, requirements, the file) and `projects` (when Projects is enabled); no segment is the overview. |
| `/manage/flows/<runId>` | Flow run detail | A summary (state, started, duration, what started it, the step, a question it waits on, why it failed), then the live visualiser beside the run's facts, build, steps, result, inputs and event log. Its back button returns to the flow's page. |
| `/jobs` | Jobs list | Browse jobs in the global project scope. Filters, counts, search and empty states use that same scope. |
| `/jobs?scope=all` | Jobs list: legacy global seed | Seeds **All projects** in the global dropdown. Each view is its own route: `/jobs/view/active`, `/jobs/view/needs-input`, `/jobs/view/paused`, `/jobs/view/completed`, `/jobs/view/failed`, `/jobs/view/cancelled`, `/jobs/view/archived` (`/jobs` is All). The status corner's Jobs counter uses `/jobs/view/active?scope=all`; the old `/jobs?view=<key>` form redirects. |
| `/jobs/<jobId>` | Job detail | Team, tasks, plan, files, messages, activity for one job. Default tab: Team. |
| `/jobs/<jobId>/<tab>` | Job detail tab | Tab segment is one of `team` (default), `tasks`, `plan`, `files`, `messages`, `activity`, and `projects` when Projects is enabled. Lowercase path segments, not querystring. |
| `/jobs/<jobId>/team/<taskId>` | Team tab deep link (by task) | Land on the Team tab with a worker session for `<taskId>` selected. The panel switches to the run that owns the task and picks the most recent session for it. Use this when you have a taskId and want "the session for this task". |
| `/jobs/<jobId>/team/<taskId>/<sessionId>` | Team tab deep link (exact session) | Same as above but selects one specific session. `<sessionId>` is the trailing UUID of the worker's sessionKey (the part after the last `:`). Needed because one task can have several sessions — a coordinator that re-spawns a worker it thinks stalled links multiple sessions to the same task. The UI mints this form when the operator clicks a sibling session so reload / share lands on exactly that conversation. |
| `/cron` | Scheduled Jobs | Scheduled jobs and timers grouped Running now, Needs attention, Up next and Paused, each with its strip of recent runs and next run; recent runs across jobs; read-only flow triggers; all in the global project scope. Status and Sort dropdowns live in the URL (`?status=all|active|attention|paused`, `?sort=next|last|name`). Project-owned writes require a concrete project; timer rows show callback progress and are not editable or cloneable here. |
| `/cron?scope=all` | Scheduled Jobs: legacy global seed | Seeds **All projects** in the global dropdown for the global list, history and flow triggers. |
| `/cron/<jobId>` | Scheduled job | One scheduled job's page: next run, last run, schedule and recent runs at a glance, every run with its result, and what it does; Run now, Pause or Resume, Edit, Clone and Delete. |
| `/cron/<jobId>/<runTs>` | Scheduled job run | The job's page with that one past run opened and scrolled to. |
| `/manage/active-agents/by-project` | Active agents | Live agent conversations in the global project scope. Filter by project, agent or sort order; open a chat or stop its active run without deleting it. |
| `/manage/active-agents/by-project?scope=all` | Active agents: legacy global seed | Seeds **All projects** in the global dropdown and shows the grouped live view. Preserve `agent` and `sort` query parameters when sharing it. |
| `/manage/active-agents/by-project/<projectId>` | Active agents in one project | The same live list narrowed to one exact project. Add `?agent=<agentId>` to narrow to one active agent, and `?sort=oldest` for longest-running first. Use a real project ID, not its name. |

## Workspaces

| Route | Page | What the user does here |
|-------|------|------------------------|
| `/workspaces` | Workspaces list (the **Files** menu row) | All workspaces. Create, delete, pin, and **Connect storage** for a cloud drive (OneDrive, Box, SharePoint, Google Drive, Dropbox, WebDAV, S3, SFTP). |
| `/workspaces/<type>` | Workspaces: one type | The type filter is a route: `/workspaces/manual`, `/workspaces/agent`, `/workspaces/job` (`/workspaces` is All). These, and `/workspaces/all`, are matched before `/workspaces/<workspaceId>`, so a workspace can never be named over them. |
| `/workspaces/<workspaceId>` | Workspace: Files | One workspace's default Files tab: browse, preview, search, upload, download and edit. A `?path=<dir>` deep-link opens a directory; add `&file=<workspace-relative-path>` to preview a file and optional `&line=<start>-<end>` to reveal a line range. |
| `/workspaces/<workspaceId>?tab=cloud` | Workspace: Cloud sync | Connected cloud folders, direction, last result, live progress, sync, full resync and detach. |
| `/workspaces/<workspaceId>?tab=knowledge` | Workspace: Knowledge | Index this Workspace with Fold, or inspect its Fold source and follow its identity to the global Fold page. |
| `/workspaces/<workspaceId>?tab=projects` | Workspace: Projects | Connect this standalone Workspace to projects as Use or Use and update. Present only when Projects is enabled. |

> For linking to a file **inside** a workspace, do not build a `/workspaces/<id>/<path>` URL — use a `workspace://` link instead (see `channel-webchat`). The `/workspaces/<id>` route opens the browser at the workspace root.

## Manage

| Route | Page | What the user does here |
|-------|------|------------------------|
| `/manage/memories` | Memories | Saved long-term memories — browse, edit, delete. |
| `/manage/memories/<slug>` | Memory Space | Opens one Space on its Readme tab. Its tabs are Readme, Read, Write, Files, Fold, Access, Sleep and, when enabled, Projects. Prefer this route when you know which Space the operator wants. |
| `/manage/memories/<slug>/fold` | Memory Space: Fold | The Space's Fold health, indexed contents, memory count, skipped-file count with reasons, token usage, search with file-line links, pause or resume, **Index changes**, and confirmed full re-index. |
| `/admin/alerts` | Alerts | Alert rules. Each tab is a route: `/admin/alerts/channels` and `/admin/alerts/history` (`/admin/alerts` is Routing). |
| `/manage/contacts` | Contacts | The address book, with the operator's own card pinned above the lists (their name, picture, timezone and notes for agents). |
| `/admin/webhooks` | Webhooks | Inbound webhook endpoints. |
| `/admin/connections` | Connections (under **Communications** in the Admin menu) | The accounts and apps agents can reach (Google, Microsoft, Dropbox, OneDrive, Box, and every messaging and email app), each with what it gives, who is signed in and its terms. Connect, reconnect and disconnect, drawn from the `connections` catalogue; its messaging apps section holds every messaging and email app with live status, set up, repair, test, inbound routing, who may message a bot, and disconnect |
| `/admin/phone-lines` | Phone lines | The telephone lines agents answer and call from, under Communications: each line's provider, numbers, where callers' words go, the model and webhook URLs with copy buttons, Test, Edit and Remove; below, the recent calls newest first with how each ended, Open chat and Hang up on a live one. Registering a line is the assistant's job (the `phone-lines` skill). |
| `/admin/agent-sharing` | Sharing (first under **Communications**) | Everything this installation shares: it opens with the list of what is shared right now (a read-only copy, files, a chat invite or a public link per row, with Open, Copy link and Stop sharing), then join requests, shares joined, and agents paired with other installations. Each tab is a route: `/admin/agent-sharing/requests`, `/admin/agent-sharing/shared-with-you`, `/admin/agent-sharing/pairing`, `/admin/agent-sharing/people` (`/admin/agent-sharing` is Shared by you). |
| `/admin/mcp` | MCP | Connect a coding harness (Claude Code, Codex, Cursor, VS Code) to this installation, in tabs: Access (the key), `/admin/mcp/harnesses` (its setup), `/admin/mcp/watch` (the line that has it watch its inbox) and `/admin/mcp/permissions`; and `/admin/mcp/signed-connections`, the outside services its agents sign in to. Its keys are listed on `/admin/api-keys/mcp`. |
| `/admin/vault` | Vault | Redirects to the canonical Items tab at `/admin/vault/items`, or to Requests when a `?request=<id>` notification deep-link is present. |
| `/admin/vault/items` | Vault: Items | Search and manage encrypted API keys, private keys, passwords, bundles and secure notes. Stored values are never displayed. Add `?query=<text>` to run the inventory search. |
| `/admin/vault/requests` | Vault: Requests | Pending operator sharing decisions. Add `?request=<id>` to highlight one request. |
| `/admin/vault/activity` | Vault: Activity | Append-only sharing history and redacted audit records. |
| `/admin/vault/<itemId>` | Vault item: Overview | The canonical Overview route for one secure item's safe metadata, sharing and assigned access; stored values remain hidden. |
| `/admin/vault/<itemId>/overview` | Vault item: Overview alias | Accepted explicit form of the same Overview surface. Prefer the shorter canonical route when creating a link. |
| `/admin/vault/<itemId>/requests` | Vault item: Requests | Pending decisions for one item. Add `?request=<id>` to highlight one request. |
| `/admin/vault/<itemId>/activity` | Vault item: Activity | Sharing history for one item. |
| `/admin/resources` | Resources | Read-only live resource monitor — memory used vs the machine's limit, CPU, a storage breakdown per mount, pressure state and history, managed browser sessions/processes with their combined private memory and recent automatic releases, and the top individual processes. Where to send the user when they ask "is my machine overloaded?" or an agent reports memory pressure. |
| `/admin/resources#memory` | Resources: Memory | Live working-set memory against the machine limit and its history graph. |
| `/admin/resources#cpu` | Resources: CPU | Live CPU use, its effective core allowance, usage history and throttling history. |
| `/admin/resources#disk` | Resources: Storage | Watched mounts, free space, pressure, and a segmented bar per mount showing what is filling it, including a System share for everything outside Arc's own folders. |
| `/admin/resources#browser-processes` | Resources: Browser | Arc-owned browser sessions and processes, their combined private memory, current idle/activity state and recent automatic releases. |
| `/admin/resources#top-processes` | Resources: Top processes | The largest individual processes by current memory, plus Arc's own runtime split. This ranking is not a safe process-memory total. |
| `/admin/engram` | Engram Overview | Global Memory Space sleep status, active and queued runs, failure streak and manual queue actions. |
| `/admin/engram/history` | Engram History | Durable sleep-run history with verified outcomes, progress and recorded errors. |
| `/admin/engram/settings` | Engram Settings | Concurrency, schedules, health checks, capacity pauses, per-Memory-Space thresholds and operator-only safety recovery. |

## Admin

Everything the operator configures or supervises about their installation lives under `/admin`. The pages below are the ones agents send people to most often, kept here so the common case needs one skill.

**The complete Admin directory is the `admin-ui-pages` skill** -- every page, every sub-tab route, and the developer-only surfaces. Load it when the page you want is not in this table, or when you need an exact sub-tab route: Admin sub-tabs are their own routes and are not guessable from the page name.

| Route | Page | What the user does here |
|-------|------|------------------------|
| `/admin` | Admin | The Admin landing page: the installation's name, runtime and version, then every section as a panel of its most-used pages and the rest. |
| `/admin/<section>` | A section's hub | Each section's own page, with its most-used pages as tiles and the rest under More in <section>: `/admin/installation`, `/admin/ai-providers`, `/admin/communications`, `/admin/security`, `/admin/memory`, `/admin/developer`. Send the operator here when they want a section rather than one page. |
| `/admin/accounts` | Accounts & Pools | Connect AI providers (OAuth, API key, custom endpoint, router), drag accounts in flat **Default Pool** order, create optional pools (`+ New pool`), and manage routers. |
| `/admin/routing` | Routing & Models | Four tabs: Chat & Rules (`/admin/routing`, with `?section=rules` and `?section=simulate`), Effort (`/admin/routing/effort`), Profiles (`/admin/routing/profiles`), and Other Uses (`/admin/routing/other/images`, `.../vision`, `.../voice`, `.../decisions`, `.../web-search`, `.../embeddings`). |
| `/admin/harnesses` | Harnesses | Four tabs: Coders (`/admin/harnesses`, coding agents by project with machine, effective pool or sign-in, and live chats), Machines (`/admin/harnesses?tab=machines`), Harnesses (`/admin/harnesses?tab=harnesses` and `/admin/harnesses/<harness>` for fallback pool, model, At a limit, Reporting, Sessions), and LLM Endpoints (`/admin/harnesses?tab=endpoints`). |
| `/admin/gateway` | Runtime | Connection and live status, component versions, Flush caches and Restart runtime, and the Advanced and Development switches. |
| `/admin/background-tasks` | Background Tasks | The runtime's scheduled maintenance tasks: when each last ran, how long it took and whether it failed, with Pause, Resume and Run now on each. Where to look when something in the background seems slow or keeps failing. |
| `/admin/resources` | Resources | Live machine health: memory, CPU, storage, pressure, browser and top processes. Where to look when something feels slow or full. |
| `/admin/usage` | Usage | Where the spend is going: totals and breakdowns by model and agent on Overview, and the individual external API calls on its API calls tab. |
| `/admin/branding` | Branding | The installation name, logo and app icon: what everyone sees. |
| `/admin/user` | User | The operator as their contact card shows them, with Open your contact card (their name, line, picture, timezone and notes for agents live there), plus the browser-local theme. |
| `/admin/vault` | Vault | Encrypted keys, passwords and secure notes. Stored values are never displayed. |
| `/admin/skills` | Skills | The catalogue of skills agents can use: browse, search and preview, and install a missing dependency. Creating, importing and editing skills happens through the assistant and on a project's Skills tab. |
| `/admin/memory/accounts` | Memory Accounts | Connected Fold and Fold Community server accounts: add an account, see where memories are kept and what leaves the instance, connect spaces, and switch automatic use. |
| `/admin/fold` | Fold Community | The open-source Fold this instance runs or connects to: its server, and search indexing across its items: health, contents, usage and controls. `?project=<canonical-id>` focuses one item. |
| `/admin/chat-meaning` | Search chats by meaning | The switch that embeds chat titles and summaries so agents find chats by meaning, its progress, and the model it is built on. |
| `/admin/backups` | Backups | Back up, move or restore the whole instance. Restore is `/admin/backups/restore`, the Log is `/admin/backups/log`, and each section of its "..." menu is its own route. |

## Deep-link patterns — quick reference

Common ID-bearing routes the agent will want to build on the fly. Substitute the placeholder with a real ID returned from a tool call (don't invent IDs):

- **Job** — `/jobs/<jobId>` · with tab `/jobs/<jobId>/plan` · worker session `/jobs/<jobId>/team/<taskId>` (exact session: append `/<sessionId>`)
- **Agent** — `/agents/<name>` · with tab `/agents/<name>/skills`
- **Workspace** — `/workspaces/<workspaceId>` (browser); files inside use `workspace://<workspaceId>/<path>` instead
- **Flow** — `/manage/flows/flow/<workspaceId>/<flowName>` (URL-encode the name) · its runs `/manage/flows/flow/<workspaceId>/<flowName>/runs`
- **Flow run** — `/manage/flows/<runId>`
- **Scheduled job** — `/cron/<jobId>` (its own page, with its runs); one specific run `/cron/<jobId>/<runTs>`
- **Memory system** — `/manage/memories/<slug>` (opens one system directly; use the `slug` from the `memory_system_list` tool, not the title) · its Fold tab `/manage/memories/<slug>/fold`
- **Memory Accounts** — `/admin/memory/accounts` (under Admin → Memory: Fold and Fold Community server accounts)
- **Restore**: one import at its current state `/admin/backups/restore?import=<importId>`, using an id from the `backup_status` tool
- **Fold Community** — `/admin/fold` · one canonical Fold item `/admin/fold?project=<canonical-id>` using an ID from the `fold_status` tool
- **Resources** — `/admin/resources` · Memory `/admin/resources#memory` · CPU `/admin/resources#cpu` · Storage `/admin/resources#disk` · Browser `/admin/resources#browser-processes` · Top processes `/admin/resources#top-processes`
- **Project** — Agents `/project/agents` · Automations `/project/automations` · Knowledge `/project/knowledge` (Memory Spaces), `/project/knowledge/workspaces`, `/project/knowledge/fold-sources`
- **Active conversations**: current global scope `/manage/active-agents/by-project` · seed All projects `/manage/active-agents/by-project?scope=all` · seed one exact project `/manage/active-agents/by-project/<projectId>` · one agent add `?agent=<agentId>`
- **New chat with an agent** — `/chat/<agentId>` (blank chat, agent pre-selected; single segment; restores a concrete project when entered from All projects)
- **Chat session** — `/chat/<sessionPath>` where `sessionPath = sessionKey.replace(/:/g, "/")` (starts `agent/…`, ≥3 segments; preserves All projects)
- **A chat's settings** — the chat's own address plus `?settings=<section>/<page>` opens its Chat settings on that page (`?settings=compaction/settings`, `?settings=compaction/history`, `?settings=pinned/add`, `?settings=all/display`; `?settings=<section>` opens the section's first page; `?settings=account-pool` is the chat's Account pool), and `?settings=<section>/<page>/<item>` also brings one setting on the page into view and marks it for a moment: `?settings=compaction/settings/trigger`, `.../summary` or `.../idle` (when to compact, the summary's size, compaction while idle). Back closes the modal.
- **Search scoped** — `/search?scope=sessions&pinned=1`
- **Admin page** — `/admin/<page>` (see the Admin table above, or the `admin-ui-pages` skill for the complete list); Routing & Models tabs are `/admin/routing` (`?section=rules`, `?section=simulate`), `/admin/routing/effort`, `/admin/routing/profiles`, and Other Uses (`/admin/routing/other/images`, `.../vision`, `.../voice`, `.../voice/transcription`, `.../voice/calls`, `.../voice/health`, `.../decisions`, `.../web-search`, `.../embeddings`); Harnesses tabs are `/admin/harnesses` (Coders), `/admin/harnesses?tab=machines`, `/admin/harnesses?tab=harnesses` (and `/admin/harnesses/<harness>`), and `/admin/harnesses?tab=endpoints`

## Rules

- **Always link, never bare paths.** `[Memories](/manage/memories)` not `/manage/memories`.
- **Root-relative paths only — always lead with `/`.** No absolute URLs, no host names (webchat) — the UI handles routing. A slash-less path (`agents/x`) resolves against the user's current page, not the root, so on a `/manage/*` page it silently becomes `/manage/agents/x` and breaks.
- **Use real IDs.** If you don't have the jobId / workspaceId / runId from a tool call, describe the page in words (e.g. "open the Jobs page and pick the one called 'X'") instead of inventing an ID.
- **Job tabs are path segments, not query params** — `/jobs/<id>/team`, not `/jobs/<id>?tab=team`. Use the lowercase tab values shown in the tables above. (Other query params like `/search?scope=…` are still case-sensitive.)
- **If a page isn't listed**, check the `admin-ui-pages` skill when it is an Admin page: only the common ones are here. Otherwise it is not part of the maintained directory, so tell the operator and offer to add it rather than guessing.

## Quoting a chat link

Moved from the base prompt (nano-misc) on 2026-11-07.

- Quoting a chat link → a session KEY is not a URL path. `agent:main:aa:<uuid>` becomes `/chat/agent/main/aa/<uuid>`: split the colons into slashes, never paste the key verbatim.
