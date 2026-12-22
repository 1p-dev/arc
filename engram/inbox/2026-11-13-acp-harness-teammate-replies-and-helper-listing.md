---
date: 2026-11-13
kind: decision
tags: [acp, harness, claude-code, codex, teammate, team-chat, reply, relay, session-index, helpers, sidebar, sessions_list, sessions_history]
topic: A teammate's message to a harness session is answered to its sender, and why harness chats were listed nowhere the operator could scope to
---

# ACP harness: teammate replies come back, and the Helpers view lists harness chats (2026-11-13)

Frank, about a harness chat on the dev host: his main agent sent it two team-chat messages, both arrived and were answered in the harness's own chat, and nothing came back to main (Claude Code tried its own messaging tool and its sender `main` collided with its own address). "dont we just use teamchat". And the harness chats are "not showing up in a session history".

## Replies come back

A harness cannot call `teammate(send)`, so the reply route every other worker uses never fires for it. `startAcpTeammateReplyRelay` (`runtime/src/agents/acp-teammate-reply.ts`) is the spawn's first-task relay (`startAcpSpawnParentStreamRelay`) pointed at the SENDER of a local incoming team-chat message: the `agent` RPC's ACP branch (`runtime/src/commands/agent.ts`) starts it before `runTurn` when the run carries `teamChat`, with `streamProgress: false` and `replyToThreadId` set. The turn's final reply reaches the sender as an `acp-progress` system entry, "<harness>'s reply to your team chat message:" and the text; a failed turn reaches it as the failure. A turn cut short on purpose (a newer message superseded it, a cancel, the caller's signal) disposes the relay and sends nothing, since the message that replaced it gets its own reply: the control plane's `onTurnSettled` outcome now carries `cancelled` (`AcpSessionManager`, set by `cancelTurnForNewPrompt`, `cancelSession` and the caller's signal), because a superseded turn can end with a thrown error or with no events at all, and a stop reason of `cancelled` alone would miss those. A tools-load continuation starts no relay. Known gap: a reply is a system entry, so the team-chat causal hop bound does not count the round trip; the sender's own judgement (acp-router says not to acknowledge) is the only brake. Not relayed: the operator's own typing (no `teamChat`), a message the session sent itself, a remote author. The relay is loaded with a dynamic import because it reaches the session-input runtime, which no other turn needs. `acp-router` now says the reply comes back, and that a message to a running harness cancels its turn.

Not done: the reply is a system entry in the sender's chat, not a team-chat card with its own `replyTo` thread; the sender answers it as it would a spawn's completion.

## Why harness chats were not listed

Read-only on the dev host, 2026-11-13: the catalogue row IS written (`session_index`: 62 of the 64 ACP sessions in `sessions.db`; the 40 with `messageCount` 0 are all from June to July 2026, none since 2026-08-09), and `sessions.list`, `session_index.list` for `agentId: claude`, the `oc_sessions_list` and `oc_sessions_history` tools (run as `agent:main:main`) and `session_team.get` / `session_team.tree` all hold the example chat. The gap was the sidebar's list views: every ACP chat is a depth-1 helper (`chatKind` helper, root the chat that spawned it), the Lead view hides helpers, and the Helpers view is scoped by `agentId = <selected agent>`, which for these rows is `claude` or `codex`: not agents in `agents.list`, so never selectable (the sidebar resets an unknown agent scope to main, `SidebarRecentChats.tsx`). The agent that started the chat never listed it.

Fix (`appendAgentScopeCondition`, `runtime/src/chat-catalog/session-index.ts`): a Helpers-only (`kinds` all `helper`) listing scoped to an agent now also takes helpers whose `rootKey` is that agent's, in `list`, `count`, `search` and `mark_all_read`. Every other view keeps `agentId = ?`. `sessions_list`'s description says harness chats are listed under `agentId: "claude"` / `"codex"`. Pin: `session-index.agent-scope.test.ts`.

Open: harness agents are still not selectable as an agent scope of their own, and the default Lead view still hides them (they are helpers by lineage). If the operator wants them in the Lead view or a "Claude Code" scope, that is a product call: a harness chat the operator can type into is arguably a chat, and `deriveChatKind` would have to say so.
