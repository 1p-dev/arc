# The Stop's "Response interrupted" badge showed no time: the converter merged the notice into the reply

Follows `engram/inbox/2026-11-11-interrupted-notice-marker-and-time.md` (commit `10fcaf18db`). The live check of that fix on dev-host (deployed head `bcbc5398ce`, 2026-11-11) found the stored Stop row correct, with `playerOneSystem.data.reason` and `data.interruptedAt`, and the rendered badge reading "Response interrupted: you stopped it" with no time. Operator ruling: "response interrupted should carry time".

## Cause

A Stop's notice is stored with the assistant role (`buildGatewayInjectedAssistantMessage`, provider `player-one`, model `gateway-injected`) after the rows of the reply it cut off. `mergeConsecutiveAssistant` in `ui/src/lib/message-converter.ts` merges consecutive assistant rows into one reply and had no exception for a row carrying a system marker. The merge spreads the earlier row, so the notice's `system` was dropped and its text became one more text part of the reply. `SmartText` then drew that part through `parseSystemEventCard(text)` (`thread/cards.tsx`), which has neither the marker nor the row's time. The marker path (`SystemNoticeCard`, `readAbortNotice({ system, text, createdAt })`) was reached only when the notice did not follow an assistant row, for example a Stop before any reply, or the closer, which follows the unanswered user message.

Two more effects of the same merge. The reply's footer named the notice's model ("gateway injected" on dev-host), because the merge keeps the later row's `model`. And the other way round was worse: when a notice was the first of two consecutive assistant rows (a Stop or a closer followed by a reply whose run was started by an event, with no visible user row between), the reply inherited the notice's marker and the whole pair was drawn as the badge alone, so the reply was not on screen.

## What is true now

- `mergeConsecutiveAssistant` never merges a row that carries `system`, in either direction. The notice then goes through `foldSystemTimelineEntries` like every other system entry: folded onto the row above as a timeline entry and drawn by `InlineSystemTimeline` and `SystemNoticeCard` from its marker, with `data.interruptedAt` as the time.
- Live and reload are one path: the `session.message` push and both history readers go through `mapRawChatMessages`, and `AgentRuntimeProvider` runs `convertToThreadMessages` over the result. There is no second converter to fix.
- A Stop row an older build stored before the marker existed is text alone. `mapRawChatMessages` gives an assistant row whose whole text is one abort notice (`isAbortNoticeText` in `ui/src/lib/abort-notice.ts`) a bare `{ type: "abort" }` marker, so it takes the same route and shows the row's own time.
- `parseSystemEventCard` still turns notice text into a badge without a time. It is now reached only for text that is not a row of its own, such as a reply that quotes a notice.
- The chat does not roll notices up by `rollupKey`; only the raw sessions view shows the key. Previews (`ui/src/lib/chat-preview-text.ts`) strip the notice and draw no badge.

## Why the fix's own tests missed it

`ui/src/test/abort-notice-badge.test.tsx` and the dev cards gallery hand `SystemNoticeCard` a marker directly, so they never ran the converter. `ui/src/test/interrupted-notice-from-transcript.test.tsx` starts from stored rows in the wire shape, runs `mapRawChatMessages` and `convertToThreadMessages`, and draws the result with the thread's own components. A notice test that builds a props object by hand proves the card and nothing about whether a row reaches it.

## The first-turn Stop that wrote no notice

Older than `10fcaf18db`. `chat.send` registers a run for Stop with `sessionId: entry?.sessionId ?? clientRunId` (`runtime/src/gateway/server-methods/chat.ts`, there since the runtime was vendored on 2026-06-11; the `agent` RPC does the same). On the first turn of a chat that has no session entry yet, the controller therefore holds the run id. The run then creates the session with an id of its own. `persistPendingChatAbortToSessionManager` (`pi-embedded-runner/chat-abort-persistence.ts`, from `6aebfbbd9f`, 2026-07-31) refused a pending stop whose `sessionId` differed from the unwinding run's, silently, so no notice was written. The web chat's new-chat path (`ui/src/hooks/useStartChat.ts`) files a chat with `session_index.assignInitial` and does not call `sessions.create`, the same as the checker's failing chats, so a person stopping the first reply of a new chat hits this (read from the code, not reproduced through the UI).

Now: a pending stop whose `sessionId` is its own `runId` (the session was unknown when the run was registered) is matched on the chat's key, which `run/attempt.ts` passes in. A mismatch logs `chat.abort notice not written:` at info with both session ids. Still open: the stop is queued under the key the client sent and the run holds the canonical key, so a client that sends a bare key (`main`) for a chat with no session still gets no notice on its first turn; the log line now says so. Resolving the session id at stop time in `chat.ts` would close that and was left alone because the gateway's stop and shutdown paths were being changed by another session.

## Not done

The inline subagent transcript (`ui/src/components/chat/SubagentInline.tsx`) draws a helper's assistant rows as markdown, so a stopped helper's notice shows there as its bracketed text, with no badge.

Verification: UI vitest on the 45 test files that import the converter or the notice reader (668 tests), eslint, `npm run typecheck`, the runtime's four abort-notice test files (56 tests), `oxfmt --check` and `scripts/check-landing.sh`, all in a worktree at `fea59686b1`. Not verified on a live host: the fix was not deployed.

## Curation follow-up

Obvious related nodes: `engram/concepts/projects/chat-synthetic-message-cards.md` (the abort badge), an internal note (how system entries reach the thread), `engram/inbox/2026-11-11-interrupted-notice-marker-and-time.md`, and `dev-skills/router-testing/SKILL.md` if the "test a notice from stored rows, not from props" rule should become a testing convention.

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
