---
name: ui-assistant-sitemap
description: "Index of the Easy web UI's main areas and their site-assist coverage: what each area is in one line, which surfaces publish assist definitions, and which ui-* skill serves them. Linked from ui-assistant; updated whenever a page gains coverage. For the full route-to-page map use web-ui-pages."
parent: ui-assistant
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
| Agents (`/agents`) | The gallery of every agent: build a new one (Forge) or find the right one. The per-agent detail page (`/agents/:name`) has its own inline chat, so no assist panel there | partial | `ui-agents` |
| Settings (`/settings/*`) | Platform configuration in tabs -- agent model routing and image-model selection, connected providers, voice, branding, and search/Fold diagnostics; the assist panel auto-opens here | partial | `ui-settings` |
| Workspaces (`/workspaces`) | The file spaces agents read and write: create, browse, upload, attach cloud or a Fold index | partial | `ui-workspaces` |
| Jobs (`/jobs`) | Background multi-agent work: a coordinator plans, dispatches workers, reports back; list plus a job's team/tasks/plan/files | partial | `ui-jobs` |
| Automations (`/automations`) | One feed of everything running by itself -- jobs, flows, scheduled tasks; opens each item, and the work-router skill explains/starts new ones | partial | `ui-automations` |
| Skills (`/skills`) | The catalogue of skills agents can use: browse, search, enable, install | partial | `ui-skills` |
| Manage (`/manage/*`, `/cron`) | Messaging, memories, contacts and scheduled jobs (actionable), plus flows, webhooks and alerts (monitoring/config) | partial | `ui-manage` |
| Usage (`/usage`) | Token and cost usage dashboards (read-only) | info | -- |
| Dashboard (`/dashboard`) | The operator overview / launchpad: active jobs, recent agents, quick actions | info | -- |
| Messages (`/activity`) | Cross-job activity feed: the operator inbox and agent-to-agent traffic | info | -- |
| Search (`/search`) | Manual cross-index search (chats, agents, sessions, files); the assistant searches the same content with its tool | info | -- |
| Backups (`/backups`) | Export / import agents, the shared skill library, and flows & jobs as zip archives; import merges with a pre-flight; audit log | info | `ui-backups` |
| Devices (`/devices`) | Devices paired to this instance; pairing/revoking is operator-managed | info | -- |

Not every surface is a page. The chrome that rides every page -- the top bar, the sidebar, the mobile bar -- is covered by the `ui-layout` skill (which leads to the `ui-header` skill for the top bar). Reach for it when the operator asks about something on screen everywhere, not part of the page itself.

Rows move from `generic` to real coverage as pages gain definitions and `ui-*` skills (the rollout procedure lives with the platform developers). When you load this index and the operator's surface has a skill, load that skill before answering.
