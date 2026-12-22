---
date: 2026-11-15
kind: problem
tags: [team-chat, team-chat-display, show-compact-hide, manager_respond, harness, remote_peer, TeamChatRuns, classifyTeamChatRow]
topic: the Show / Compact / Hide setting for messages between agents now folds a coding harness's reports; what was checked live and what is not built
---

# Messages between agents: a harness's report now folds in Compact and Hide (2026-11-15)

Frank asked to make sure "show/compact/hide" works for messages between agents. Checked on dev-host in the test project with a main chat that started a Player One helper (`teammate` start, two `teammate send`s, two replies), and with roll 56's trashed test arc, whose Claude Code harness reported with `manager_respond`.

## What worked already

- The setting is `teamChatDisplay` on the operator's contact card (`contacts.update`, read by `contacts.operator.get`), one value for every chat. The control is All chats › Display › "Messages between agents" (`ui/src/components/chat-settings/all-chats/AllChatsDisplayPage.tsx`), and the chat's actions menu has the same choice.
- Show draws every card. Compact folds each run of consecutive team rows (the manager's outgoing brief and sends, the helper's replies, the manager's teammate-only steps) into one line, "Dev-host · 2 messages", that opens on a tap. Hide leaves a small marker with the count (`data-team-chat-run="hide"`), which opens the same way. The operator's messages and the agent's replies with words are never folded.
- A change in the modal redraws the open chat at once: `setMode` in `OperatorIdentityContext.tsx` sets the mode before the write returns. Now pinned in `ui/src/test/team-chat-runs.test.tsx` ("redraws an open chat at once when the operator picks a mode in Chat settings").
- A model-fallback notice inside a run stays visible: it is the row's `InlineSystemTimeline`, outside `TeamChatFold`, by design.

## What did not

- **A coding harness's report was drawn in full in Compact and Hide.** `manager_respond` (and a harness on a key) writes the row through `runtime/src/gateway/server-methods/chat-send-harness.ts` with `remote_peer` provenance and an author `{ kind: "agent", peerId: "mcp:agent:claude:acp:<id>" }`, and no team-chat record. `classifyTeamChatRow` (`ui/src/lib/team-chat-display.ts`) counted only first-class records, so the row was `other`. Screenshot: `.local/arc-build/shots/agent-messages/11-hide-harness-report-drawn-in-full.png`.
- Fix: a user row whose `remotePeer.author.kind` is `agent` is a card, named on the run's line by `remoteAuthorPresentation` ("Dev-host ↔ Claude Code · e45 · 2 messages"; the run carries `names` beside `agentIds`). An author of kind `notice` (drawn as nothing) is `quiet`. A human, a visitor, or a remote row with no author block stays `other`: a person's words never fold.

## Not built, on purpose or not yet

- **No per-chat ("This chat") override.** The This chat area has Compaction and Pinned items only. The September build skipped it ("the ask was instance-wide"); it would be a session-index field read by `TeamChatRunsProvider` before the operator's mode. Left for Frank, since another lane is reorganising the modal.
- **Hide draws a marker, not nothing**, as designed in #809 so a stuck helper stays findable; the setting's help text says "or a small marker".
- Rows with only the older `inter_session` provenance (a controller's `subagents` steer, legacy `sessions_send`, task completions, restart nudges) are still never folded. In the operator's own chats these are now rare; folding them would need the thread's marker dispatch (`UserMessage.tsx`) shared with the classifier.
- A chat a harness on a key started with MCP `chat_start` is an ordinary `agent:<id>:aa:<uuid>` chat, so in Compact or Hide its harness messages fold too, leaving the agent's replies beside markers.
