---
name: ui-active-agents
description: "The Active agents page (/manage/active-agents/by-project): genuinely live agent conversations grouped by project, with agent and sort selectors, streaming latest-message previews, chat links, run timing, the turn-queue panel (concurrency budget, queued runs with positions, pause reasons, the operator's Pause/Resume control), and the Stop agent control. Load when the operator asks who is working now, why work is queued or paused, wants the live chat behind a running agent, or needs an exact project-scoped link."
parent: ui-manage
metadata:
  openclaw:
    emoji: "\U0001F7E2"
disable-model-invocation: true
---

# Active agents (web UI)

The [Active agents page](/manage/active-agents/by-project) is the operator's live view of conversations that are running now. It appears in the System section of the desktop sidebar and mobile menu. The page starts with the project selected in the global header. Its first row puts the **All projects** switch and Refresh action on the right; the icon, title and live scope description sit immediately below, followed by the project/agent/sort filters. The all-project view groups each conversation under the project that owns the chat. This is different from the recent-chats list in the sidebar, which is history and includes conversations that are no longer running. The page's description says so under the title, and an **Explain more** button beside it opens this panel.

## Linking to the right view

- **Current selected project:** `/manage/active-agents/by-project`
- **All projects, grouped by project:** `/manage/active-agents/by-project?scope=all`
- **One exact project:** `/manage/active-agents/by-project/<projectId>`
- **One agent within either view:** add `?agent=<agentId>`
- **Longest-running first:** add `?sort=oldest`

Use a real project ID from the project tools. Do not substitute the project's display name. A project's URL is independent of the project selected in the operator's header, so it is safe to share and reload.

## What each card means

- The large avatar and name identify the agent currently working.
- The centre names the chat and shows its latest user or agent line. While the agent is replying, this becomes the moving live reply.
- Run started is how long the current work has been active. Chat created and Last updated describe the conversation itself.
- **Open chat** preserves the exact conversation and goes to its normal chat page.
- **Stop agent** interrupts the active run but keeps the chat and any partial reply. It does not delete, reset or archive the conversation.

Project scope comes from the project chosen in the global header, widened by the **All projects** switch; the page has no project selector of its own. A `/by-project/<projectId>` link still scopes to exactly that project whatever the header says, which is how you send an operator to one project's live work. The agent selector contains agents represented in the current active set, and sort changes between latest activity and longest running. Keep `scope=all`, `agent` and `sort` when building a link unless the operator asks to narrow it.

## The queue panel

Above the conversation list, a queue panel appears whenever this instance has a turn concurrency budget or work is queued or paused. The budget caps how many agent turns execute at once (derived from the instance's CPU allocation, or set by `agents.defaults.maxConcurrentTurns`); excess runs queue and start automatically when a slot frees — queued work is never dropped and needs no retry.

- The status line shows slots in use against the budget and how many runs are queued; a few slots are always reserved for chat, so chat turns never wait behind background work.
- A stats strip shows the envelope the cap is defending: turn slots, CPU (with throttling, or the core count when nothing is throttled), memory used against the limit, and disk. Each colours amber or red as its own pressure state rises, so the operator can see whether to pause, wait, or free something. Values read "unknown" rather than zero when the monitor has no fresh reading.
- Each queued run shows its agent, lane (Chat, Subagent, Memory, Scheduled), dispatch position and how long it has waited. Runs marked Priority jump the background queue.
- When background work is paused the panel says why: an operator pause, or the system holding dispatch while disk space is critical. Chat turns still run while paused.
- **Pause background work / Resume background work** is the operator's control (gateway method `queue.pause`). Resuming lifts only the operator pause; a system hold (critical disk) clears itself when the condition does.

The `resource_status` tool reports the same budget, executing counts and queue under `turns`, which is the way to check queue state from a conversation.

## What you can do

The `oc_active_runs` tool can help diagnose in-flight and restart-interrupted work, and the session tools can inspect a conversation when you have its exact key. There is no general agent-callable control for stopping an arbitrary operator conversation. Be clear about that limit: you can link the operator to the card, but the operator presses **Stop agent** on the page.

When the operator asks who is active, answer the question rather than narrating every visible field. Use this page when they want to watch, filter, open or stop the live conversation.

Coverage is partial because reading and explaining active work is supported, but the page's Stop agent control has no equivalent general tool for the assistant.
