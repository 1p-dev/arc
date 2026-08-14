---
name: ui-manage
description: "Router for the Manage area of the Easy web UI (/manage/*, /agents, /workspaces, /activity and /cron). One hop to the relevant ui-* leaf or platform skill. Instance configuration and supervision moved to the Admin menu -- see the ui-admin skill."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "\U0001F5C2"
disable-model-invocation: true
---

# Manage (web UI) -- router

Manage is one flat list in the main sidebar: the surfaces the operator works *with*. Configuring or supervising the instance itself is a separate menu -- use the `ui-admin` skill for anything under `/admin/*`. There are no longer System or Advanced sub-sections here.

Match the page in front of the operator to its skill -- one hop, not the family:

| Page | Skill | For |
|---|---|---|
| Agents (`/agents`) | the `ui-agents` skill | the agent gallery for the selected project; tags, counts, All projects, new agent |
| Active agents (`/manage/active-agents/by-project`) | the `ui-active-agents` skill | genuinely live agent conversations; selected project by default, `scope=all` for the grouped global view; open or stop a run |
| Project (`/project`) | the `ui-projects` skill | the selected project: overview, agents, automations, resources, knowledge, instructions, advanced |
| Memories (`/manage/memories`) | the `ui-memories` skill | saved long-term memories and per-agent memory |
| Workspaces (`/workspaces`) | the `ui-workspaces` skill | workspaces, files, cloud sync and their Fold identity |
| Contacts (`/manage/contacts`) | the `ui-contacts` skill | the address book |

`/activity`, the cross-job message and activity feed, is still a working route but no longer has a menu row; link it directly when it is genuinely what the operator wants.

Automations sits above Manage as its own expander:

| Page | Skill | For |
|---|---|---|
| Scheduled jobs (`/cron`) | the `ui-cron` skill | selected-project recurring jobs and timers by default, with All projects in the first action row and the title below |
| Flows (`/manage/flows`) | the `flow-router` skill (and the `easy-flows` skill) | selected-project Flowdown library/runs by default, with All projects in the first submenu row and the title below; providers and configs are shared |
| Jobs (`/jobs`) | the `ui-jobs` skill | job list and job detail |

**Moved to Admin.** Vault, Fold, Engram, LLM Endpoints, Communications, Webhooks, Alerts, Resources, Observe, Skills, Usage, Devices and Backups all live under `/admin/*` now. Their old `/manage/*` and bare paths still redirect, but route the operator with the `ui-admin` skill and the new paths.

Standing rule from the `ui-assistant` skill: the operator can see the page. Don't open by reciting the rows on screen -- answer the question, act with your tools, and name only what the page is not currently showing.
