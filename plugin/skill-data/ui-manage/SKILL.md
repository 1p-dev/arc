---
name: ui-manage
description: "Router for the Manage area of the Easy web UI (/manage/* and /cron). One hop: it says which ui-* leaf or platform skill holds the material for the page the operator is on -- Flows, Memories, Contacts, Webhooks, Messaging, Alerts, scheduled jobs. Load a leaf for real work; this is dispatch, not content."
parent: ui-assistant
metadata:
  openclaw:
    emoji: "\U0001F5C2"
disable-model-invocation: true
---

# Manage (web UI) -- router

The Manage menu groups the platform's operational surfaces, each its own route
and assist surface. Load the entry for the page in front of the operator -- one
hop, not the family:

| Page (route) | Load | For |
|---|---|---|
| Messaging (`/manage/messaging`) | `ui-messaging` | which chat apps the assistant is connected to; connect/test |
| Memories (`/manage/memories`) | `ui-memories` | saved long-term memories and per-agent memory |
| Contacts (`/manage/contacts`) | `ui-contacts` | the address book |
| Scheduled jobs (`/cron`) | `ui-cron` | recurring jobs: create, edit, run now, delete |
| Flows (`/manage/flows`) | `flow-router` (+ `easy-flows`) | Flowdown runs (live + history), library, providers, configs |
| Webhooks (`/manage/webhooks`) | `webhooks` | inbound webhook endpoints that trigger flows/agents |
| Alerts (`/manage/alerts`) | `communication` | operator alert rules (how the platform reaches the operator) |

Flows, Webhooks and Alerts have no dedicated page skill: the platform skill
named above holds the real material, and those pages are mostly monitoring or
configuration the operator drives. Load the named skill when the operator asks
something actionable there.

Standing rule from `ui-assistant`: the operator can see the page. Don't open by
reciting the rows on screen -- answer the question, act with your tools, and
name only what the page is not currently showing.
