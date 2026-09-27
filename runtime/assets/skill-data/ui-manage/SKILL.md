---
name: ui-manage
description: "Router for the Manage area of the Easy web UI (/manage/*, /agents, /workspaces, /activity and /cron): agents, active agents, project, memories, files, contacts, messages, flows and scheduled jobs. Load when the operator asks about one of those pages and its page skill is not yet known."
tags: [manage, manage-menu, work-surfaces, active-agents, project, memories, files, workspaces, contacts, messages, activity, flows, scheduled, jobs]
parent: ui-assistant
metadata:
  easy:
    emoji: "\U0001F5C2"
disable-model-invocation: true
---

# Manage (web UI) -- router

Manage is one flat list in the main sidebar: the surfaces the operator works *with*. Configuring or supervising the instance itself is a separate menu -- use the `ui-admin` skill for anything under `/admin/*`.

Match the page in front of the operator to its skill -- one hop, not the family:

| Page | Skill | For |
|---|---|---|
| Agents (`/agents`) | the `ui-agents` skill | the agent gallery in the global project scope; tags, counts, and concrete-project agent creation |
| Active agents (`/manage/active-agents/by-project`) | the `ui-active-agents` skill | genuinely live agent conversations in the global project scope; `scope=all` remains a global-link seed; open or stop a run |
| Project (`/project`) | the `ui-projects` skill | the selected concrete project: overview, agents, automations, resources, knowledge, instructions, advanced; hidden in All projects |
| Memories (`/manage/memories`) | the `ui-memories` skill | saved long-term memories and per-agent memory |
| Workspaces (`/workspaces`) | the `ui-workspaces` skill | workspaces, files, cloud sync and their Fold identity |
| Contacts (`/manage/contacts`) | the `ui-contacts` skill | the address book |

`/activity`, the cross-job message and activity feed, is a working route with no menu row; link it directly when it is genuinely what the operator wants.

Automations sits above Manage as its own expander:

| Page | Skill | For |
|---|---|---|
| Scheduled jobs (`/cron`) | the `ui-cron` skill | recurring jobs and timers in the persisted global project scope |
| Flows (`/manage/flows`) | the `flow-router` skill (and the `easy-flows` skill) | Flowdown Library and Runs in the persisted global project scope; Providers and Configs stay shared and scope-free |
| Jobs (`/jobs`) | the `ui-jobs` skill | job list and job detail |

**Moved to Admin.** Vault, Fold, Engram, LLM Endpoints, Messaging, Webhooks, Alerts, Resources, Observe, Skills, Usage, Devices and Backups all live under `/admin/*` now. Their old `/manage/*` and bare paths still redirect, but route the operator with the `ui-admin` skill and the new paths.

Standing rule from the `ui-assistant` skill: the operator can see the page. Don't open by reciting the rows on screen -- answer the question, act with your tools, and name only what the page is not currently showing.
