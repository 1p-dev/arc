---
name: ui-active-agents
description: "The Active Agents page (/manage/active-agents/by-project): live agent conversations by project, the turn-queue panel with Pause and Resume, and Stop agent. Load when the operator asks who is working now, why work is queued or paused, or wants the chat behind a running agent."
tags: [active-agents, running, live, queue, queued, turn-queue, concurrency, budget, pause, paused, resume, stop, streaming, preview, sort, timing, monitor, grouped, chat-links, message-previews, selectors, pause-reasons, shared-with-you]
parent: ui-manage
metadata:
  player-one:
    emoji: "\U0001F7E2"
disable-model-invocation: true
---

# Active Agents (web UI)

The Active Agents page is the operator's live view of conversations that are running now. It is the last page in the Dashboard section of the sidebar, after Scheduled; the Dashboard's **Agents** and **Commands** figures open it. The page follows the project selected in the sidebar's project row; choosing **All projects** there groups each conversation under the project that owns the chat. **Refresh** re-reads the list, and the agent and sort selectors narrow it. This is different from the recent-chats list in the sidebar, which is history and includes conversations that are no longer running. The page's description says so under the title, and an **Explain more** button beside it opens this panel.

## Linking to the right view

- **Current selected project:** `/manage/active-agents/by-project`
- **All projects, grouped by project:** `/manage/active-agents/by-project?scope=all`
- **One exact project:** `/manage/active-agents/by-project/<projectId>`
- **One agent within either view:** add `?agent=<agentId>`
- **Longest-running first:** add `?sort=oldest`

Use a real project ID from the project tools. Do not substitute the project's display name. A project's URL is independent of the project selected in the operator's header, so it is safe to share and reload.

## What each card means

- The avatar and name identify the agent currently working; an agent shared from another instance wears a **Shared with you** badge, because it runs there.
- The centre names the chat and shows its latest user or agent line. While the agent is replying, this becomes the moving live reply.
- Run started is how long the current work has been active. Chat created and Last updated describe the conversation itself.
- **Open chat** preserves the exact conversation and goes to its normal chat page.
- **Stop agent** interrupts the active run but keeps the chat and any partial reply. It does not delete, reset or archive the conversation.

Project scope comes only from the global project dropdown; the page has no scope control of its own. A legacy `?scope=all` link seeds **All projects**, while `/by-project/<projectId>` seeds that exact project, so both remain safe reloadable links. The agent selector contains agents represented in the current active set, and sort changes between latest activity and longest running. Keep `scope=all`, `agent` and `sort` when building a global link unless the operator asks to narrow it.

## The queue panel

Above the conversation list, a queue panel appears whenever this instance has a turn concurrency budget or work is queued or paused. The budget caps how many agent turns execute at once (`agents.defaults.maxConcurrentTurns`, the one turn limit, set from the instance's memory and cores at its first start and changed in Admin, Runtime; under the older `turnLimitMode` "lanes" it may instead be derived from the CPU allocation, or absent); excess runs queue and start automatically when a slot frees; queued work is never dropped and needs no retry.

- The status line shows slots in use against the budget and how many runs are queued; a few slots are always reserved for chat, so chat turns never wait behind background work.
- A stats strip shows the envelope the cap is defending: turn slots, CPU (with throttling, or the core count when nothing is throttled), memory used against the limit, and disk. Each colours amber or red as its own pressure state rises, so the operator can see whether to pause, wait, or free something. Values read "unknown" rather than zero when the monitor has no fresh reading.
- Each queued run shows its agent, lane (Chat, Subagent, Memory, Scheduled), dispatch position and how long it has waited. Runs marked Priority jump the background queue.
- When background work is paused the panel says why: an operator pause, or the system holding dispatch while disk space is critical. Chat turns still run while paused.
- **Pause background work / Resume background work** is the operator's control. Resuming lifts only the operator pause; a system hold (critical disk) clears itself when the condition does.

The `oc_resource_status` tool reports the same budget, executing counts and queue under `turns`, which is the way to check queue state from a conversation.

## What you can do

The `oc_active_runs` tool can help diagnose in-flight and restart-interrupted work, and the session tools can inspect a conversation when you have its exact key. There is no general agent-callable control for stopping an arbitrary operator conversation. Be clear about that limit: you can link the operator to the card, but the operator presses **Stop agent** on the page.

When the operator asks who is active, answer the question rather than narrating every visible field. Use this page when they want to watch, filter, open or stop the live conversation.

Coverage is partial because reading and explaining active work is supported, but the page's Stop agent control has no equivalent general tool for the assistant.
