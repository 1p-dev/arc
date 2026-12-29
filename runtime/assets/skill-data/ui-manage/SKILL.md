---
name: ui-manage
description: "Router for the Manage area of the Arc web UI (/agents, /manage/teams, /project, /manage/memories, /workspaces, /manage/contacts, /apps and /activity): agents, teams, project, memories, files, contacts, apps and messages. Also routes the pages in the ribbon's Dashboard menu, which are not in Manage: Active, Flows, Jobs, Scheduled and Active agents. Load when the operator asks about one of those pages and its page skill is not yet known."
tags: [manage, manage-menu, work-surfaces, active-agents, teams, team, project, memories, files, workspaces, contacts, apps, messages, activity, flows, scheduled, jobs]
parent: ui-assistant
metadata:
  player-one:
    emoji: "\U0001F5C2"
disable-model-invocation: true
---

# Manage (web UI) -- router

Manage sits on the ribbon after Dashboard; its menu holds the surfaces the operator works *with*. Configuring or supervising the instance itself is a separate menu -- use the `ui-admin` skill for anything under `/admin/*`.

Match the page in front of the operator to its skill -- one hop, not the family:

| Page | Skill | For |
|---|---|---|
| Agents (`/agents`) | the `ui-agents` skill | the agent gallery in the global project scope; tags, counts, and concrete-project agent creation |
| Teams (`/manage/teams`) | the `ui-teams` skill | named groups of agents, each with a role: one row a team in the selected project; a team's own page with its members and the team view (managers above a line, workers stacked in groups by role), sheets to edit them, and a Projects tab |
| Project (`/project`) | the `ui-projects` skill | the selected concrete project: overview, agents, automations, resources, knowledge, instructions, advanced; hidden in All projects |
| Memories (`/manage/memories`) | the `ui-memories` skill | saved long-term memories and per-agent memory |
| Files (`/workspaces`, workspaces) | the `ui-workspaces` skill | workspaces, files, cloud sync and their Fold identity |
| Contacts (`/manage/contacts`) | the `ui-contacts` skill | the address book |
| Apps (`/apps`) | the `arc-apps` skill | every Arc app (Open and an On the menu switch for the ribbon) plus the **Pages** tab (`/apps/pages`) |

`/activity`, the cross-job message and activity feed, is a working route with no menu row; link it directly when it is genuinely what the operator wants.

Dashboard sits on the ribbon above Manage: pressing it opens `/dashboard` (the `ui-dashboard` skill: the Board, and Running with status cards, warnings and one list of running and recent work), and its menu holds these pages, in this order:

| Page | Skill | For |
|---|---|---|
| Flows (`/manage/flows`) | the `flow-router` skill (and the `player-one-flows` skill) | Flowdown Library (flows grouped by what needs attention) and Runs in the persisted global project scope, a page per flow (`/manage/flows/flow/<workspaceId>/<flowName>`); Providers and Configs stay shared and scope-free |
| Jobs (`/jobs`) | the `ui-jobs` skill | job list and job detail |
| Scheduled jobs (`/cron`) | the `ui-cron` skill | recurring jobs and timers in the persisted global project scope |
| Active agents (`/manage/active-agents/by-project`) | the `ui-active-agents` skill | genuinely live agent conversations in the global project scope; `scope=all` remains a global-link seed; open or stop a run |

**Moved to Admin.** Vault, Fold, Engram, LLM Endpoints, Messaging, Webhooks, Alerts, Resources, Observe, Skills, Usage, Devices and Backups all live under `/admin/*` now. Their old `/manage/*` and bare paths still redirect, but route the operator with the `ui-admin` skill and the new paths.

Standing rule from the `ui-assistant` skill: the operator can see the page. Don't open by reciting the rows on screen -- answer the question, act with your tools, and name only what the page is not currently showing.
