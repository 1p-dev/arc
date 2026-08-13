---
name: ui-assistant-sitemap
description: "Coverage map of the Easy web UI, including page chrome, Projects, Workspaces, Memories, Resources, Fold, Vault, Engram, LLM Endpoints and Trash. Each row names the route, purpose, honest coverage and ui-* skill."
metadata:
  openclaw:
    emoji: "\U0001F5FA"
disable-model-invocation: true
---

# Site-assist sitemap

The web UI's main areas, one line each, with their assist coverage. This is the coverage index, not the route map -- for linking the operator to any page, load `web-ui-pages`. An area listed without a skill still works through the generic assistant plus your tools.

| Area | What it is | Coverage | Skill |
|---|---|---|---|
| Chat (`/`, `/chat/*`) | The main conversation surface; has its own inline chat, so no assist panel here | -- | -- |
| Agents (`/agents`) | The selected project's agent gallery by default, with scoped tag counts and an explicit `scope=all` view from the first-row **All projects** switch; build a new one through Forge or find the right one. The per-agent detail page (`/agents/:name`) has no dedicated assist panel; chatting with an agent is on the main chat surface | partial | `ui-agents` |
| Active agents (`/manage/active-agents/by-project`) | Genuinely live agent conversations for the selected project by default or grouped globally with `scope=all`, with exact chat links, moving latest replies and an operator Stop control | partial | `ui-active-agents` |
| All agents (`/agents/all`) | Site-wide agent instructions: `ALL-AGENTS.md` is loaded into every agent's prompt on this site. Edit it here, keep it short, and consolidate rather than append | full | `ui-agents` |
| Manage Project (`/project`) | First-class project scoping: a project groups its own agents, workspaces, memories, automations, contacts and chats. Overview shows the current scope and edits project details; Agents (`/project/agents`) manages the team; Automations (`/project/automations`) manages Jobs, Flows and Scheduled Tasks; Resources (`/project/manage`) manages Contact Lists and project skills; Knowledge (`/project/knowledge`) manages shared Memory Spaces, standalone Workspaces and Fold Sources; Instructions (`/project/instructions`) edits the project's `PROJECT-AGENTS.md`; Advanced (`/project/advanced`) starts the logged deletion review. The header project selector switches the active project and scopes the app. Feature-gated, so it can be off | partial | `ui-projects` |
| Settings (`/settings/*`) | Platform configuration in tabs: agent model routing, image-model selection, connected providers, voice, branding and local search diagnostics; the assist panel auto-opens here | partial | `ui-settings` |
| Workspaces (`/workspaces`) | The file spaces agents read and write: create, browse, upload, attach cloud storage, and link through to their Fold health | partial | `ui-workspaces` |
| Jobs (`/jobs`) | Project-scoped background multi-agent work with All projects on the right of the first submenu row and its title below: a coordinator plans, dispatches workers, reports back; list plus a job's team/tasks/plan/files | partial | `ui-jobs` |
| Automations (`/automations`) | Project-scoped feed of jobs, flows and scheduled tasks with All projects on the right of the first submenu row and its title below; opens each item, and the work-router skill explains/starts new ones | partial | `ui-automations` |
| Skills (`/skills`) | The catalogue of skills agents can use: browse, search, enable, install | partial | `ui-skills` |
| Manage and System (`/manage/*`, `/cron`) | Operational pages including messaging, memories, contacts, scheduled jobs and chat timers, plus Active agents, Fold, flows, webhooks, alerts and Resources | partial | `ui-manage` |
| Resources (`/manage/system`) | Read-only live machine health: memory, CPU, disk, pressure and history, managed browser sessions/processes with a private-memory total and recent automatic releases, and top individual processes | partial | `ui-system` |
| Memories (`/manage/memories`) | Project-scoped Memory Spaces with contracts, files, a Fold tab for search, health, usage and indexing controls, access, sleep, project connections, creation, rescan and recoverable trash | partial | `ui-memories` |
| Fold (`/manage/fold`, under Advanced) | Global overview of every accessible Fold item: health, indexed contents, memory counts, token usage, search, pause or resume, and indexing controls | full | `ui-fold` |
| Engram (`/manage/engram`) | Global Memory Space sleep queue, run history, health checks, scheduling and operator-only safety recovery | partial | `ui-engram` |
| Vault (`/manage/vault`) | Encrypted credentials and secure notes: the Items inventory with tag search, pending operator access requests (Requests tab), sharing history and audit (Activity tab); per-item sharing as chips with project scopes including all projects. Stored values are never shown | partial | `ui-vault` |
| LLM Endpoints (`/manage/endpoints`) | One OpenAI-compatible endpoint for calling every Easy model from external apps, with quickstarts and tenant API keys. Key creation, one-time copying and revocation are operator-only | info | `ui-endpoints` |
| Usage (`/usage`) | Token and cost usage dashboards (read-only) | info | -- |
| Dashboard (`/dashboard`) | The operator overview and launchpad: active work, recent agents, Memory Space health and quick actions. The live Agents figure opens Active agents, and memory warnings can start guided repair | partial | -- |
| Messages (`/activity`) | Cross-job activity feed: the operator inbox and agent-to-agent traffic | info | -- |
| Search (`/search`) | Manual cross-index search (chats, agents, sessions, files), including chats hidden from the sidebar; open one and use Unhide to restore its sidebar row. The assistant searches the same content with its tool | info | -- |
| Backups (`/backups`) | Project-aware export/import of project bundles or selected resources, with dependency planning, project and Fold-source connection mapping, merge-by-default apply and an audit log | info | `ui-backups` |
| Devices (`/devices`) | Devices paired to this instance; pairing/revoking is operator-managed | info | -- |
| Trash (`/trash`) | Deleted chats across projects: preview, restore, counted selection, project-wide actions and permanent deletion with linked-child and generation safety | partial | `ui-trash` |

Not every surface is a page. The chrome that rides every page -- the top bar, the sidebar, the mobile bar -- is covered by the `ui-layout` skill (which leads to the `ui-header` skill for the top bar). Reach for it when the operator asks about something on screen everywhere, not part of the page itself.

Rows move from `generic` to real coverage as pages gain definitions and `ui-*` skills (the rollout procedure lives with the platform developers). When you load this index and the operator's surface has a skill, load that skill before answering.
