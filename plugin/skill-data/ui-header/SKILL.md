---
name: ui-header
description: "The web UI's top bar (the strip across the top of every page): the logo/home, the back button, the search box, chat controls (pin, rename), the consolidated status panel, a live resource gauge, and the notes/inbox shortcuts. What each one is and how to answer questions about it. It is a global element, not a page, so there is no marker for it; reach for this when the operator asks about something 'up the top'."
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
- **Status** (right) -- one activity button replaces the separate provider indicators. Its first tab is **System**, with compact CPU, memory, task, running-agent, job, scheduled-task, and gateway-client summaries. It deliberately has no graphs or Resources-page link. Each provider or signed-in provider account gets a separate two-line tab: its short name above the original provider icon and live quota values. The panel scrolls overflowing tabs horizontally and lists clipped tabs in its vertical-dots menu. The button turns red and subtly pulses when any provider tab has an error, cooldown, or red-level usage. An alerting tab offers **Mute until change**, which clears when the provider's alert state changes, and **Mute forever**, which suppresses that provider's future alerts until manually removed. Both survive page reloads. A permanent mute stays visible and reversible on a healthy provider tab. To answer "which account am I on", "what plan", or "how much have I used", the `whoami` and `providers_info` tools carry the account, plan, and rate tier; the `models-providers` skill is the wider surface.
- **Resource gauge** (right) -- a separate frost button shows live memory as an amount and percentage. Clicking it opens the existing resource panel with memory and CPU sparklines, activity, disk information, and top processes. The button turns red when memory or CPU nears its ceiling. The `ui-system` skill covers the full monitor on the Resources page; the `oc_resource_status` tool reads the same snapshot from anywhere, so answer "is my machine overloaded?" with the tool rather than pointing at the button. A site-wide banner also appears when pressure goes high or critical.
- **Shortcuts** -- quick links to notes and the operator inbox. Jobs no longer has a top-bar shortcut.
- **Mobile** -- on a narrow screen the menu and profile collapse into this bar.

## Coverage

Informational: you explain the top bar and answer the questions it raises with your tools (search, account, usage, machine load), but you do not click it for the operator. The one thing it surfaces that you can change lives elsewhere -- branding, on Settings → Site.
