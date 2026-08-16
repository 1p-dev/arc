---
name: ui-active-agents
description: "The Active agents page (/manage/active-agents/by-project): genuinely live agent conversations grouped by project, with project and agent selectors, streaming latest-message previews, chat links, run timing, and the operator's Stop agent control. Load when the operator asks who is working now, wants the live chat behind a running agent, or needs an exact project-scoped link."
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

The project selector chooses one exact project or the grouped all-project view. The agent selector contains agents represented in the current active set. The sort selector changes between latest activity and longest running. Keep `scope=all`, `agent` and `sort` when building a link unless the operator asks to narrow it.

## What you can do

The `oc_active_runs` tool can help diagnose in-flight and restart-interrupted work, and the session tools can inspect a conversation when you have its exact key. There is no general agent-callable control for stopping an arbitrary operator conversation. Be clear about that limit: you can link the operator to the card, but the operator presses **Stop agent** on the page.

When the operator asks who is active, answer the question rather than narrating every visible field. Use this page when they want to watch, filter, open or stop the live conversation.

Coverage is partial because reading and explaining active work is supported, but the page's Stop agent control has no equivalent general tool for the assistant.
