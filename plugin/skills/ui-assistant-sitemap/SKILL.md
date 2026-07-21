---
name: ui-assistant-sitemap
description: "Map of the Easy web UI: every main area (Agents, Settings, Workspaces, Jobs, Skills, Manage, Usage, Dashboard, Search, Backups, Devices) on one line with its route, what it does, and which ui-* skill covers it -- plus the page chrome (top bar, sidebar). Load it to find where a feature lives, decide which page to send the operator to, or check whether a surface has dedicated assist coverage. The web-ui-pages skill is the full route-to-page map; this is the coverage index over it."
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
| Agents (`/agents`) | The gallery of every agent: build a new one (Forge) or find the right one. The per-agent detail page (`/agents/:name`) has no dedicated assist panel; chatting with an agent is on the main chat surface | partial | `ui-agents` |
| Active agents (`/manage/active-agents/by-project`) | Genuinely live agent conversations grouped by project, with exact chat links, moving latest replies and an operator Stop control | partial | `ui-active-agents` |
| Manage Project (`/project`) | First-class project scoping: a project groups its own agents, workspaces, memories, automations, contacts and chats. Overview shows the current scope and edits project details; Agents (`/project/agents`) manages the team; Automations (`/project/automations`) manages Jobs, Flows and Scheduled Tasks; Resources (`/project/manage`) manages Contact Lists and project skills; Knowledge (`/project/knowledge`) manages shared Memory Spaces, standalone Workspaces and Fold Sources; Advanced (`/project/advanced`) starts the logged deletion review. The header project selector switches the active project and scopes the app. Feature-gated, so it can be off | partial | `ui-projects` |
| Settings (`/settings/*`) | Platform configuration in tabs -- agent model routing and image-model selection, connected providers, voice, branding, and search/Fold diagnostics; the assist panel auto-opens here | partial | `ui-settings` |
| Workspaces (`/workspaces`) | The file spaces agents read and write: create, browse, upload, attach cloud or a Fold index | partial | `ui-workspaces` |
| Jobs (`/jobs`) | Background multi-agent work: a coordinator plans, dispatches workers, reports back; list plus a job's team/tasks/plan/files | partial | `ui-jobs` |
| Automations (`/automations`) | One feed of everything running by itself -- jobs, flows, scheduled tasks; opens each item, and the work-router skill explains/starts new ones | partial | `ui-automations` |
| Skills (`/skills`) | The catalogue of skills agents can use: browse, search, enable, install | partial | `ui-skills` |
| Manage and System (`/manage/*`, `/cron`) | Operational pages including messaging, memories, contacts and scheduled jobs, plus Active agents, flows, webhooks, alerts and the Resources monitor | partial | `ui-manage` |
| Engram (`/manage/engram`) | Global Memory Space sleep queue, run history, health checks, scheduling and operator-only safety recovery | partial | `ui-engram` |
| Vault (`/manage/vault`) | Encrypted credentials and secure notes: the Items inventory with tag search, pending operator access requests (Requests tab), sharing history and audit (Activity tab); per-item sharing as chips with project scopes including all projects. Stored values are never shown | partial | `ui-vault` |
| LLM Endpoints (`/manage/endpoints`) | One OpenAI-compatible endpoint for calling every Easy model from external apps, with a quickstart and tenant API-key table; the assistant can explain the endpoint and keys and link the page, but key creation/revocation is operator-only in the UI | partial | -- |
| Usage (`/usage`) | Token and cost usage dashboards (read-only) | info | -- |
| Dashboard (`/dashboard`) | The operator overview / launchpad: active work, recent agents and quick actions; its live Agents figure opens Active agents | info | -- |
| Messages (`/activity`) | Cross-job activity feed: the operator inbox and agent-to-agent traffic | info | -- |
| Search (`/search`) | Manual cross-index search (chats, agents, sessions, files); the assistant searches the same content with its tool | info | -- |
| Backups (`/backups`) | Export / import agents, the shared skill library, and flows & jobs as zip archives; import merges with a pre-flight; audit log | info | `ui-backups` |
| Devices (`/devices`) | Devices paired to this instance; pairing/revoking is operator-managed | info | -- |

Not every surface is a page. The chrome that rides every page -- the top bar, the sidebar, the mobile bar -- is covered by the `ui-layout` skill (which leads to the `ui-header` skill for the top bar). Reach for it when the operator asks about something on screen everywhere, not part of the page itself.

Rows move from `generic` to real coverage as pages gain definitions and `ui-*` skills (the rollout procedure lives with the platform developers). When you load this index and the operator's surface has a skill, load that skill before answering.
