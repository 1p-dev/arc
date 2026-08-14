---
name: ui-header
description: "The web UI's top bar: project identity and selector, contextual back controls, search, provider-account status with Background services, the separate live resource gauge, and notes or inbox shortcuts."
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
- **Provider status** (right) -- the provider button opens one tab per connected provider account, with the original provider icon, short account label, live quota values, cooldowns and sign-in faults. Overflowing tabs scroll horizontally and clipped tabs also appear in the vertical-dots menu. The button turns red and subtly pulses for a new provider error, cooldown or red-level quota. Opening the panel acknowledges the current alert; it returns only when that provider's state changes. Each tab can **Mute until change**, **Mute forever** or **Unmute alerts**. Muting quiets the attention pulse without changing routing, cooldowns or quota. Mutes are browser-local and survive reloads. The panel links to provider management. To answer "which account am I on", "what plan", or "how much have I used", use the `whoami` and `providers_info` tools; the `models-providers` skill is the wider surface.
- **Background services** (inside the provider menu) -- shows outside services using Easy's language models. Fold appears as **Memory indexing**, described as "Keeps searchable memory up to date", with a [View Fold](/admin/fold) link. Its one-hour and 24-hour numbers are a live in-memory gauge and reset with the gateway; they are not persisted Fold accounting. Use the `fold_status` tool or the `ui-fold` skill for per-item health and persisted token usage, and the `easy-gateway-usage` skill to explain the distinction.
- **Resource gauge** (right) -- a separate frost button shows live memory as an amount and percentage. Clicking it opens the read-only resource panel. Its Memory, CPU, Disk, Managed browsers and Top processes summaries each open the matching section of the Resources page (`/admin/resources#memory`, `/admin/resources#cpu`, `/admin/resources#disk`, `/admin/resources#browser-processes`, `/admin/resources#top-processes`). Commands and Agents running open `/manage/active-agents/by-project?scope=all`; Jobs opens `/jobs/view/active?scope=all`; Scheduled tasks opens `/cron?scope=all`. These global counters deliberately enable **All projects** in the destination page's first submenu/action row; the icon, title and description render immediately below that row. The footer opens the top of Resources. The button turns red when memory or CPU nears its ceiling. The `ui-system` skill covers the full monitor and its browser private-memory total; the `ui-active-agents` skill covers the running-agent link; the `oc_resource_status` tool reads the machine snapshot from anywhere. A site-wide banner also appears when pressure goes high or critical, and a full-width red band renders above the top bar itself (pushing it down) while the instance is in out-of-memory safe mode after a memory restart -- it carries a **Clear safe mode** button that needs admin rights; the `ui-system` skill covers what safe mode holds.
- **Shortcuts** -- quick links to notes and the operator inbox.
- **Mobile** -- on a narrow screen the menu and profile collapse into this bar.

Opening the project selector or an indicator popover lightly darkens the interface below the top bar. Clicking that dimmed area closes the open menu through the same outside-click behaviour as clicking elsewhere.

The open chat's own controls float over the chat surface at its top-left as a small two-button pill that takes no space from the transcript. An **information** button (the *i* icon) opens the chat's details -- its title, which agent it is with, when it was created, how many agents are taking part, how long since the last message, the message count, and the model -- with a pencil there to rename it. A **chat actions** button (the vertical dots) opens rename, fork, pin or unpin, and **Hide from sidebar** for a visible chat or **Unhide** for a hidden one. When the chat has subagent chats, the menu also has a separate toggle to show or hide them inline. Hiding changes only sidebar visibility: Search still finds the chat and opening it preserves the transcript and route. The title and pin live behind these two icons. The `chat_info` tool reads the same details from inside the conversation -- the chat's identity, title, project, pin state, counts and link -- so answer "which chat is this" or file a report with the tool rather than describing the panel.

## Coverage

Informational: explain the top bar and answer what it raises with your tools (projects, search, account, usage, machine load), but do not click it for the operator. Changes live on their owning pages or toolsets, such as project management on Manage Project and branding on Admin → Branding.
