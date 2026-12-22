> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A: a chat with an imported agent is counted, titled and listed in the sidebar

Lane `{a2aindex}`, 2026-09-23, A2A sharing round.

## The bug

Live on a test instance (operator, 2026-09-23): chats with an IMPORTED agent (runtime type `a2a`, keys like `agent:peer-<id>-player-one:aa:<uuid>`) never appeared in the sidebar. The transcript held the operator's message and the remote agent's reply, but the chat's `session_index` row in `1p.db` had `messageCount 0`, `lastText`/`lastTextAt` NULL and an empty `title`, for every chat with that agent. `sidebar.chats.list` (`runtime/src/sidebar/store.ts`) lists nothing below `messageCount >= 1`.

## The cause

A local chat's rows reach the catalogue through ONE place: the `before_message_write` hook in `runtime/src/sessions/session-index-hooks.ts`, fired by the runner's guarded session manager (`guardSessionManager`) for every row a run writes. An imported agent's chat has no local run: the operator's row is written by `sendA2aConversationMessage` (`a2a/conversation/outbound.ts`, `appendUserTranscriptMessage`) and the reply by `appendA2aProjectedReply` (`a2a/conversation/projection-append.ts`, `appendAssistantTranscriptMessage`, reached by every reply route: the stream, the reconcile pull and the late-reply webhook all go through the ingress). Neither writer told the catalogue. The run end is also where `scheduleAutoTitle` fires (`gateway/server-chat.ts`), so the chat never got an auto title either.

## The fix

- The hook's body moved into `indexTranscriptMessage` (`runtime/src/sessions/session-index-message.ts`): text extraction, internal-provenance handling, the unread decision (`hasDynamicSurface(key, "webchat")`), `sessionIndexOnMessage`, the `session_index.updated` event and the derived-title write through the title authority. The hook now calls it and nothing else.
- The two A2A writers call the same function with the row they wrote, and only when a row was really written (a retried send or a duplicate reply is not counted). `appendA2aProjectedReply` also calls `scheduleAutoTitle`, the reply being the imported chat's equivalent of a run end.
- No new SQLite writer: `sessionIndexOnMessage` is the existing one, so the write census is unchanged.
- System entries (`gateway/system-entry.ts`, e.g. `a2a-delivery-failed`, transfer notices) are not counted, in any chat, before or after: they never reached the hook. Same rule for the imported chat.

## The hosting side

A hosted shared chat (`agent:<id>:a2a:<hash>`) and a team room (the same key, two or more conversations) are written by a LOCAL run (the ingress delivers the peer's words through `deliverSessionInput`), so the hook counts them and they were already listed. `chatKind` is `chat`, no sidebar key fragment hides `:a2a:`, and the room marker (`participantCount`) does not affect listing. The paired e2e (`runtime/test/a2a/conversation-round-trip.e2e.test.ts`, "puts each chat in its own instance's sidebar") asserts both sides; `runtime/src/a2a/conversation/imported-chat-catalogue.test.ts` covers the direct chat with real stores plus the hosted and team-room rows through the hook.

## Existing stale rows

They heal on the chat's next message: the count restarts from 0 (earlier rows are not recounted, one is enough to be listed), the preview moves, a derived title comes from the next user message and the auto-titler then names the chat from the whole transcript. No startup reindex covers them. `session_index.reindex` (Settings and Admin Search, "reindex sessions") only upserts what `sessions.list` hands it, which carries no `messageCount` and no preview by default, and takes the larger count, so it does not heal these rows either.

## Current retrieval

- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
