# Fork, rewind and delete message are off in coding-harness chats (lane Y, 23 Nov 2026)

**Ruling (Frank, 23 Nov 2026):** "the fork/rewind/delete stuff seems like a lot of work, can we disable those features for now on harness chats". A harness keeps its own context, so the three message actions change only Arc's transcript: a rewind or a deleted message takes nothing out of the harness's session, and a fork starts a harness session with none of the history before it. `coding-harness.md` recorded it as a known limit; it is now off.

**One signal, both sides:** the chat's key, `agent:<id>:acp:<uuid>`. The UI reads it with `isAcpHarnessSession` (`ui/src/lib/agent-detail-policy.ts`), the runtime with `isAcpSessionKey` (`runtime/src/routing/session-key.ts`), which `chat.fork` already used.

**UI:** `offeredTranscriptActions` (`ui/src/components/assistant-ui/thread/contexts.ts`) is the one place a chat's transcript actions are withheld, and it takes the session key now. A harness chat gets none of the four: Fork from here, Rewind to here, Delete message and, because they rewind first, Try again and edit-and-resend. A message already hides an action whose callback is absent, so nothing else changed.

**Runtime:** `chat.fork`, `chat.rewind` and `chat.deleteMessage` (`gateway/server-methods/chat-mutations.ts`) refuse a harness chat before they queue behind its lane, with `unsupported_session_kind` and one sentence (`harness-chat-mutation-refusal.ts`). The refusal comes before the transcript is resolved, so an agent or another client is refused the same way for any key of that shape. `chat.fork` had its own in-lane refusal ("ACP sessions cannot be forked."); it is gone in favour of the shared one. `chat.redactCredentials` is not refused: it removes secrets from the transcript and is not one of the three.

**The chat's own Fork is hidden too (coordinator, 23 Nov 2026):** the more menu (`ChatHeaderControls.tsx`) and the sidebar row, pinned or not (`sessionRowActions` takes the session key now, `ui/src/components/sidebar/recent-chats/session-rows.ts`), on the same key signal. The runtime had refused it for a harness chat already; `chat.fork` answers with the shared sentence.

**Not changed, listed for the operator:**
- **Try again** and edit-and-resend are hidden in harness chats as a consequence (they call `chat.rewind`). The loss is a retry after a failed harness turn: the person retypes instead.
- A fork or rewind that also acts on the harness's own session is not built.

**Words:** `player-one-ui` (the message menu, the chat's more menu), `ui-agents` (the harness chat paragraph), `ui-layout` (sidebar row fork), `docs/technical/subsystems/coding-harness.md` (the known limit), the comment in `ui/src/lib/harness-agent-features.ts`. `channel-webchat` was checked and left alone: it is what the operator sees in a webchat chat for an Arc agent, and a harness chat does not load it.

**Tests:** `runtime/src/gateway/server-methods/chat-mutations.test.ts` (each of the three refuses a harness chat and leaves the transcript, keys and chat list alone, and works on an ordinary chat with the same transcript; the key's case does not walk past it), `ui/src/test/harness-chat-transcript-actions.test.tsx` (the policy and a rendered message menu: none of the three in a harness chat, all three in an ordinary one), `ui/src/test/a2a-remote-chat-actions.test.ts` (takes the key now). `ui/src/test/chat-header-controls.test.tsx` (the more menu has no Fork in a harness chat) and `ui/src/test/sidebar-sessions.test.ts` (a harness chat's row has no Fork, an ordinary row keeps it).
