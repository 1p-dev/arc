---
name: ui-assistant-sitemap
description: "Coverage index of the Easy web UI: each area's route, what it is, how much the site assistant covers there, and which page skill holds it. Load when the operator asks what the assistant can do on a page, or you need the page skill for a surface."
tags: [sitemap, coverage, site-assist, areas, surfaces, pages, partial, full, info, chrome]
metadata:
  easy:
    emoji: "\U0001F5FA"
disable-model-invocation: true
---

# Site-assist sitemap

The web UI's main areas, one line each, with their assist coverage. This is the coverage index, not the route map -- for linking the operator to any page, load `web-ui-pages`, or `admin-ui-pages` for the complete Admin directory. An area listed without a skill still works through the generic assistant plus your tools.

| Area | What it is | Coverage | Skill |
|---|---|---|---|
| Chat (`/`, `/chat/*`) | The main conversation surface; has its own inline chat, so no assist panel here | -- | -- |
| Easy Rider panel (`/rider`, `/rider/<agentId>`, `/rider/<agentId>/<sessionId>`, `/rider/view`) | The side panel and the preview window the Easy Rider app opens on a paired computer, drawn by this instance; an inline chat, so no assist panel | -- | `ui-rider-panel` (the app around it: `ui-rider-app`; the browser extension's own panel around it: `ui-rider-browser-panel`) |
| Agents (`/agents`) | The agent gallery in the global project scope, with tag counts using the same scope; Forge creation requires a concrete project. The per-agent detail page (`/agents/:name`) has no dedicated assist panel; chatting with an agent is on the main chat surface | partial | `ui-agents` |
| Active agents (`/manage/active-agents/by-project`) | Genuinely live agent conversations in the global project scope, with exact chat links, moving latest replies and an operator Stop control; legacy `scope=all` and exact-project URLs seed the global dropdown | partial | `ui-active-agents` |
| All agents (`/agents/all`) | Site-wide agent instructions: `ALL-AGENTS.md` is loaded into every agent's prompt on this site. Edit it here, keep it short, and consolidate rather than append | full | `ui-agents` |
| Manage Project (`/project`) | Manages one concrete project's agents, workspaces, memories, automations, contacts, chats, instructions and settings. The global header selector owns scope; this row is hidden in **All projects**, and direct `/project/*` navigation returns to the Dashboard. Feature-gated, so it can be off | partial | `ui-projects` |
| Admin (`/admin`) | The second menu: everything the operator configures or supervises about the installation. Its own menu, with **Back to site** as its first row; like the main sidebar it resizes and collapses to an icon rail, and every group is open until the operator closes it. Overview lists every page | partial | `ui-admin` |
| Admin > Branding (`/admin/branding`) | The instance's name, logo, app icon and colours: what everyone sees | partial | `ui-site` |
| Admin > User (`/admin/user`) | A link to the operator's contact card (their name, line, picture, timezone and notes for agents), plus the browser-local light/dark theme. Was a tab on Branding | partial | `ui-site` |
| Admin > Runtime (`/admin/gateway`) | The running runtime: connection and live status, the Advanced and Development toggles, Flush Caches, the single Restart Runtime, and read-only component versions | partial | `ui-gateway` |
| Admin > Providers (`/admin/providers`) | Connected AI services, signed-in accounts, provider order | partial | `ui-providers` |
| Admin > Agent Models (`/admin/models`) | Model routing: Default, Effort (`/admin/models/effort`), Advanced Routing (`/admin/models/routing`), Simulate (`/admin/models/simulate`) and Web Search (`/admin/models/web-search`), each its own route | full | `ui-models` |
| Admin > Image Models (`/admin/images`) | Generation, the image-generation model; Vision (`/admin/images/vision`), the model that describes images agents are sent | partial | `ui-images` |
| Admin > Embedding Models (`/admin/embedding-models`) | The installation's default embedding model, the model that turns text into embeddings | partial | `ui-embedding-models` |
| Admin > Voice Models (`/admin/voice`) | The installation's voice models, one pick per voice provider; Health and agents (`/admin/voice/health`) holds the voice checks and each agent's voice, which is set on the agent's page | partial | `ui-voice` |
| Admin > Judgement Models (`/admin/judgement-models`) | The model the judge tool answers with when a call names none | partial | `ui-judgement-models` |
| Admin > Messaging (`/admin/channels`) | Every messaging and email connection, including installed extension channels, with its live status: connect, disconnect, repair, refresh and test | partial | `ui-messaging` |
| Admin > Phone lines (`/admin/phone-lines`) | The telephone lines agents answer and call from, with the provider URLs, Test, Edit and Remove, and the recent calls with Open chat and Hang up on a live one; a line is registered by asking the assistant | partial | `ui-phone-lines` |
| Admin > Chat Index (`/admin/search`) | Session and full-text index diagnostics and rebuilds, with a running rebuild followed live while the page is open; behind Advanced | info | `ui-search-index` |
| Admin > Devices (`/admin/devices`) | Every paired browser and Easy Rider computer: pairing requests to approve, Rename, Forget against Revoke, stale housekeeping. Approving, revoking and renaming are the operator's on the page; listing and forgetting Easy Rider computers is the `oc_nodes` tool's | partial | `ui-devices` |
| Admin > Agent Sharing (`/admin/agent-sharing`) | Agents shared between Easy installations, in five tabs that are each a route: Shared by you (publish with a short profile, the link, who has access), Requests (`/admin/agent-sharing/requests`, approve with the code the other person sends), Shared with you (`/admin/agent-sharing/shared-with-you`, paste a link, see the card before asking, send the code, the agents that arrived, join a chat), Public links (`/admin/agent-sharing/public-links`, a sandboxed agent anyone may talk to) and People & agents (`/admin/agent-sharing/people`, everybody who talked to an agent here, as contacts to rename or open). Entering a code to approve a request, and turning one down, are the operator's on the page; the rest is also on the `a2a_connections` tool | partial | `ui-agent-sharing` |
| Admin > MCP (`/admin/mcp`) | Connect a coding harness such as Claude Code, Codex or Cursor to Easy in three steps: a key (create, paste or reissue), the harness with one prompt or the lines by hand, and the watch line; what a harness can do in a closed panel | info | `ui-mcp` |
| Workspaces (`/workspaces`, reached from the **Files** menu row) | The file spaces agents read and write: create, browse, upload, attach cloud storage, and link through to their Fold health | partial | `ui-workspaces` |
| Jobs (`/jobs`) | Background multi-agent work in the global project scope: a coordinator plans, dispatches workers and reports back; list plus a job's team, tasks, plan and files | partial | `ui-jobs` |
| Automations (`/automations`) | Feed of jobs, flows and scheduled tasks in the global project scope; opens each item, and the work-router skill explains or starts new ones when a concrete project is selected | partial | `ui-automations` |
| Scheduled Jobs (`/cron`) | Ordinary scheduled jobs and short current-chat timers in the global project scope: create, edit, run now or delete a job; timer rows show callback progress and stay read-only | full | `ui-cron` |
| Skills (`/admin/skills`) | The catalogue of skills agents can use: browse, search and preview, and install a missing dependency | partial | `ui-skills` |
| Manage (`/manage/*`, `/agents`, `/workspaces`, `/activity`, `/cron`) | The work surfaces: agents, active agents, project, memories, workspaces, contacts, messages, plus flows and scheduled jobs under Automations | partial | `ui-manage` |
| Resources (`/admin/resources`) | Read-only live machine health: memory, CPU, pressure and history, a storage breakdown per mount showing what is filling each disk, managed browser sessions/processes with a private-memory total and recent automatic releases, and top individual processes | partial | `ui-system` |
| Memories (`/manage/memories`) | Project-scoped Memory Spaces with contracts, files, a Fold tab for search, health, usage and indexing controls, access, sleep, project connections, creation, rescan and recoverable trash | partial | `ui-memories` |
| Contacts (`/manage/contacts`) | The address book of people and agents the operator's agents can reach, in lists, and the operator's own card: name, picture, timezone and notes for agents | partial | `ui-contacts` |
| Fold (`/admin/fold`) | Global overview of every accessible Fold item: health, indexed contents, memory counts, token usage, search, pause or resume, and indexing controls | full | `ui-fold` |
| Engram (`/admin/engram`) | Global Memory Space sleep queue, run history, health checks, scheduling and operator-only safety recovery | partial | `ui-engram` |
| Vault (`/admin/vault`) | Encrypted credentials and secure notes: the Items inventory with tag search, pending operator access requests (Requests tab), sharing history and audit (Activity tab); per-item sharing as chips with project scopes including all projects. Stored values are never shown | partial | `ui-vault` |
| LLM Endpoints (`/admin/endpoints`) | OpenAI-compatible and Anthropic-compatible endpoints for calling every Easy model from external apps, with quickstarts | info | `ui-endpoints` |
| API keys (`/admin/api-keys`) | The keys external apps authenticate with, under Security, in two tabs: LLM endpoints and MCP (`/admin/api-keys/mcp`, harness keys). Creation, reissue, one-time copying and revocation are operator-only | info | `ui-endpoints` |
| Usage > Overview (`/admin/usage`) | Token and cost usage dashboards (read-only), on rolling Today / 7 / 30 / 90 day windows | info | -- |
| Usage > API calls (`/admin/usage/calls`) | Individual calls external apps made through the LLM endpoints: model, prompt size and excerpt, tokens, cost, duration and outcome, filtered by key, model and outcome | full | `ui-endpoints` |
| Dashboard (`/dashboard`) | The operator overview and launchpad: active work, recent agents, Memory Space health and quick actions. The live Agents figure opens Active agents, and memory warnings can start guided repair. An alert row above the agents names provider accounts whose sign-in has died, linking to Providers to reconnect | partial | -- |
| Messages (`/activity`) | Cross-job activity feed: the operator inbox and agent-to-agent traffic | info | -- |
| Search (`/search`) | Manual cross-index search (chats, agents, sessions, files) in the global project scope, including chats hidden from the sidebar; open one and use Unhide to restore its sidebar row. Search's own `scope` query selects result type, not project scope. A zero-result state names the project or agent narrowing the search and offers a one-click widen. The assistant searches the same content with its tool | info | -- |
| Backups (`/admin/backups`) | Back up, move or restore the whole instance: Back up now with two choices, Download a backup (each part as it is written, into a folder, or as one file) or Move to another Easy by code, and Past backups below; Pull from another Easy and a drop zone on Restore (`/admin/backups/restore`), the Log tab (`/admin/backups/log`), with per-type sections and Import chosen items in a "..." menu. The operator presses every button; the assistant reads the state read-only | info | `backup-router` (the page: `ui-backups`) |
| Trash (`/trash`) | Deleted chats across projects: preview, restore, counted selection, project-wide actions and permanent deletion with linked-child and generation safety | partial | `ui-trash` |

Not every surface is a page. The chrome that rides every page -- the top bar, the sidebar, the mobile bar -- is covered by the `ui-layout` skill (which leads to the `ui-header` skill for the top bar). Reach for it when the operator asks about something on screen everywhere, not part of the page itself.

Rows move from `generic` to real coverage as pages gain definitions and `ui-*` skills (the rollout procedure lives with the platform developers). When you load this index and the operator's surface has a skill, load that skill before answering.
