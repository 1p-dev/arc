---
name: ui-manage
description: "Router for the Manage area of the Easy web UI (/manage/* and /cron). One hop to the relevant ui-* leaf or platform skill, including the global Fold page under Advanced."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "\U0001F5C2"
disable-model-invocation: true
---

# Manage (web UI) -- router

The Manage expander contains direct Manage entries plus nested System and Advanced sections. This router follows the `/manage/*` route family, so pages keep the same skill routing when their visual menu section changes. Match the page in front of the operator to its skill -- one hop, not the family:

| Page | Skill | For |
|---|---|---|
| Active agents (`/manage/active-agents/by-project`, under System) | the `ui-active-agents` skill | genuinely live agent conversations; selected project by default, `scope=all` for the grouped global view; open or stop a run |
| Messaging (`/manage/messaging`) | the `ui-messaging` skill | registered messaging and email connections; status, connect and test |
| Vault (`/manage/vault`, under System) | the `ui-vault` skill | searchable encrypted credentials and secure notes, safe metadata, access, rotation, deletion, lock status and migration controls |
| Fold (`/manage/fold`, under Advanced) | the `ui-fold` skill | global health, indexed contents, memory counts, token usage, search, pause or resume, and indexing controls |
| LLM Endpoints (`/manage/endpoints`, under Advanced) | the `ui-endpoints` skill | OpenAI-compatible external model endpoint, quickstarts and operator-managed API keys |
| Memories (`/manage/memories`) | the `ui-memories` skill | saved long-term memories and per-agent memory |
| Contacts (`/manage/contacts`) | the `ui-contacts` skill | the address book |
| Scheduled jobs (`/cron`) | the `ui-cron` skill | selected-project recurring jobs and timers by default, with All projects in the first action row and the title below |
| Flows (`/manage/flows`) | the `flow-router` skill (and the `easy-flows` skill) | selected-project Flowdown library/runs by default, with All projects in the first submenu row and the title below; providers and configs are shared |
| Webhooks (`/manage/webhooks`) | the `webhooks` skill | inbound webhook endpoints that trigger flows/agents |
| Alerts (`/manage/alerts`) | the `communication` skill | operator alert rules (how the platform reaches the operator) |
| Resources (`/manage/system`) | the `ui-system` skill | read-only machine health: memory vs limit, CPU, disk, pressure and history, managed browser sessions/processes with a private-memory total and recent releases, and top individual processes |
| Engram (`/manage/engram`) | the `ui-engram` skill | global Memory Space sleep queue, run history, scheduling, health checks and safety recovery |

Flows, Webhooks and Alerts have no dedicated page skill: the platform skill named above holds the real material, and those pages are mostly monitoring or configuration the operator drives.

**Observe** (`/manage/observe`, shown only in development mode) is a read-only LLM trace viewer -- for each agent turn, the exact system prompt, the last user turn, the tools that were loaded, and token counts. It has no skill and no agent action: its own page assistant carries the material, and the operator reads it. For platform-wide token spend, that is the Usage page, not Observe.

Standing rule from the `ui-assistant` skill: the operator can see the page. Don't open by reciting the rows on screen -- answer the question, act with your tools, and name only what the page is not currently showing.
