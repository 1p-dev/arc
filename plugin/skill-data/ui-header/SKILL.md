---
name: ui-header
description: "The web UI's top bar (the strip across the top of every page): project identity and selector, contextual back controls, search, consolidated status panel, live resource gauge, and notes/inbox shortcuts. What each one is and how to answer questions about it. It is a global element, not a page, so there is no marker for it; reach for this when the operator asks about something 'up the top'."
parent: ui-layout
metadata:
  openclaw:
    emoji: "\U0001F51D"
disable-model-invocation: true
---

# The top bar (global header)

The strip across the top of every page. The operator can see it, so do not recite it -- this is for answering "what's that thing up the top" and acting on what it represents.

## What is up there

- **Project identity and selector** (left) -- the current project's avatar opens the Dashboard. Beside it, only the dark clipped-name and chevron control opens the searchable project picker. The picker switches the whole UI's project scope; its rows also pin favourites or open a project's Overview, and its footer manages the current project or creates one. It is absent when projects are disabled. The `projects` and `ui-projects` skills carry the project model and management page.
- **Back** -- on a detail page, steps back up a level.
- **Search** -- searches across the operator's chats, agents, sessions, and files. Although it lives in the top bar, it follows the horizontal centre of the main content column as the sidebar or site-assist panel changes width. It is the same index the `context_search` tool reads, so when the operator wants to find something, run the `context_search` tool yourself and answer, rather than pointing them at the box.
- **Status** (right) -- one activity button replaces the separate provider indicators. Its first tab is **System**, with compact CPU, memory, task, running-agent, job, scheduled-task, and gateway-client summaries. It deliberately has no graphs or Resources-page link. Each provider or signed-in provider account gets a separate two-line tab: its short name above the original provider icon and live quota values. The panel scrolls overflowing tabs horizontally and lists clipped tabs in its vertical-dots menu. The button turns red and subtly pulses when any provider tab has an error, cooldown, or red-level usage. Opening the panel acknowledges the current alerts, so the pulse settles once the operator has looked and returns only when a provider's state actually changes (a new error, recovery, or fresh cooldown). Each provider tab carries a **mute** control -- a speaker icon that opens a small dropdown -- for silencing that provider's alerts. **Mute until change** silences the current alert but clears itself the moment the provider's state changes (a recovery, a new error, or a fresh cooldown), so a genuinely new problem still gets through; it is offered only while the tab is actually alerting. **Mute forever** silences that provider until you unmute it and is always available; a mute-until-change can be escalated to forever from the same menu. **Unmute alerts** restores them. Muting only quiets the red-pulse attention -- it does not touch the underlying cooldown or usage, so the provider keeps working and its quota still shows. Mutes are per browser and survive reloads, and a permanent mute stays visible and reversible on the provider's tab even once it is healthy. To answer "which account am I on", "what plan", or "how much have I used", the `whoami` and `providers_info` tools carry the account, plan, and rate tier; the `models-providers` skill is the wider surface.
- **Resource gauge** (right) -- a separate frost button shows live memory as an amount and percentage. Clicking it opens the existing resource panel with memory and CPU sparklines, activity, disk information, and top processes. Its **Agents running** row opens the Active agents page, while Jobs and Scheduled tasks open their own live lists. The button turns red when memory or CPU nears its ceiling. The `ui-system` skill covers the full monitor on the Resources page; the `ui-active-agents` skill covers the running-agent link; the `oc_resource_status` tool reads the machine snapshot from anywhere. A site-wide banner also appears when pressure goes high or critical.
- **Shortcuts** -- quick links to notes and the operator inbox. Jobs no longer has a top-bar shortcut.
- **Mobile** -- on a narrow screen the menu and profile collapse into this bar.

Opening the project selector or an indicator popover lightly darkens the interface below the top bar. Clicking that dimmed area closes the open menu through the same outside-click behaviour as clicking elsewhere.

The open chat's own controls float over the chat surface at its top-left as a small two-button pill that takes no space from the transcript. An **information** button (the *i* icon) opens the chat's details -- its title, which agent it is with, when it was created, how many agents are taking part, how long since the last message, the message count, and the model -- with a pencil there to rename it. A **chat actions** button (the vertical dots) opens rename, fork, pin or unpin, and -- only when the chat has subagent chats -- a toggle to show or hide them inline. The title and pin live behind these two icons.

## Coverage

Informational: explain the top bar and answer what it raises with your tools (projects, search, account, usage, machine load), but do not click it for the operator. Changes live on their owning pages or toolsets, such as project management on Manage Project and branding on Settings → Site.
