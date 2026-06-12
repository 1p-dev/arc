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
| Settings (`/settings/*`) | Platform configuration in tabs -- model routing, connected providers, voice, branding, and search/Fold diagnostics; the assist panel auto-opens here | partial | `ui-settings` |
| Workspaces (`/workspaces`) | File workspaces: browse, preview, upload | generic | -- |
| Jobs (`/jobs`) | Multi-agent job orchestration: teams, tasks, runs | generic | -- |
| Skills (`/skills`) | Skill library: browse, enable, configure | generic | -- |
| Manage (`/manage/*`, `/cron`) | Messaging, memories, contacts and scheduled jobs (actionable), plus flows, webhooks and alerts (monitoring/config) | partial | `ui-manage` |
| Usage (`/usage`) | Token and provider usage dashboards | generic | -- |

Not every surface is a page. The chrome that rides every page -- the top bar, the sidebar, the mobile bar -- is covered by the `ui-layout` skill (which leads to the `ui-header` skill for the top bar). Reach for it when the operator asks about something on screen everywhere, not part of the page itself.

Rows move from `generic` to real coverage as pages gain definitions and `ui-*` skills (the rollout procedure lives with the platform developers). When you load this index and the operator's surface has a skill, load that skill before answering.
