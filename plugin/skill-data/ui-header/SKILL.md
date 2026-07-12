---
name: ui-header
description: "The web UI's top bar (the strip across the top of every page): the logo/home, the back button, the search box, chat controls (pin, rename), the usage chips (token use and the signed-in subscription account), a live memory/CPU load gauge, and the notes/inbox/jobs shortcuts. What each one is and how to answer questions about it. It is a global element, not a page, so there is no marker for it -- reach for this when the operator asks about something 'up the top'."
parent: ui-layout
metadata:
  openclaw:
    emoji: "\U0001F51D"
disable-model-invocation: true
---

# The top bar (global header)

The strip across the top of every page. The operator can see it, so do not recite it -- this is for answering "what's that thing up the top" and acting on what it represents.

## What is up there

- **Logo / home** (left) -- the operator's instance logo; clicking it starts a fresh chat. The logo and the accent colour come from the instance branding, which is changed on Settings → Site (the `ui-site` skill), not here.
- **Back** -- on a detail page, steps back up a level.
- **Search** -- searches across the operator's chats, agents, sessions, and files. It is the same index the `context_search` tool reads, so when the operator wants to find something, run the `context_search` tool yourself and answer, rather than pointing them at the box.
- **Chat controls** (only while a chat is open) -- pin the chat so it stays at the top of the list, and rename it inline.
- **Usage chips** (right) -- live token use and the signed-in subscription account behind the current model. A chip appears only for a provider that reports real usage (a Claude or ChatGPT plan's rate limits, or local token counts); a provider with no usage source shows no chip rather than a misleading one. To answer "which account am I on", "what plan", or "how much have I used", the `whoami` tool and the `providers_info` tool carry the account, plan, and rate tier; the `models-providers` skill is the wider surface.
- **Load gauge** (right) -- a small MEM/CPU chip: live memory and CPU stacked, its colour tracking the machine's pressure state (ok / elevated / high / critical) and each value blinking as it nears its limit. Clicking it opens a mini panel with sparklines. The `ui-system` skill covers the full monitor (the Resources page); the `oc_resource_status` tool reads the same snapshot from anywhere, so answer "is my machine overloaded?" with the tool rather than pointing at the chip. A site-wide banner also appears when pressure goes high or critical.
- **Shortcuts** -- quick links to notes / inbox and to jobs.
- **Mobile** -- on a narrow screen the menu and profile collapse into this bar.

## Coverage

Informational: you explain the top bar and answer the questions it raises with your tools (search, account, usage, machine load), but you do not click it for the operator. The one thing it surfaces that you can change lives elsewhere -- branding, on Settings → Site.
