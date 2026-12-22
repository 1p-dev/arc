---
date: 2026-06-23
topic: detail-less-run-failures-become-durable-system-entries
related: 2026-06-18-chat-error-card-provider-vs-gateway
---

# Detail-less run failures are now durable system entries, not just floats

## The two error-render paths (and the gap)

A chat error can reach the UI two ways, and they are NOT the same thing:

1. **Floating / client-injected** -- `useChatSync.injectRunFailure` synthesises a
   `**Error:** ...` assistant message and appends it to the LOCAL message list.
   Rendered by `parseSystemEventCard` -> `parseErrorBubble` -> `ErrorBubbleCard`.
   It is browser-only, has no transcript position, and floats to the bottom.
2. **Durable / system entry** -- the gateway writes a typed `openclawSystem`
   entry via `appendSystemEntry`. Rendered by `SystemNoticeCard` (the
   `SYSTEM_ERROR_TYPES` branch -> `ErrorBubbleCard`). It is persisted in
   transcript order and survives reload.

The gateway's durable write (server-chat.ts `emitChatFinal` error path,
server-methods/chat.ts `broadcastChatError`) was **gated on `errorMessage`**. So
a run that failed WITHOUT a captured error (the "no detailed lifecycle error
reached this browser" case) wrote nothing durable, and the UI floated a
client-only placeholder forever (re-injected on every poll while the session
status stayed `failed`). That is the "why does this keep floating to the bottom"
bug.

## The fix: always persist a failure, with or without detail

New system-entry type `run-incomplete` (forwardToModel **false** -- a UI
affordance, the model gains nothing from "the run didn't finish"). New
`classifyRunErrorToSystemEntry(errorMessage?, ctx)` in system-entry-classify.ts:
returns a `run-incomplete` entry when there is no detail, else delegates to
`classifyErrorToSystemEntry`. Both run-error write sites now persist on EVERY
failure (gate changed from `if (errorMessage)` to `if (sessionKey)`), carrying
`data.runId`.

Text matters for cross-layer rendering: the entry text is "The agent run failed.
No detailed error was captured." -- phrased so the UI's pure classifier
(`classifyLLMError`) maps it to its `run_incomplete` category, which renders the
calm "That response didn't finish / Continue" card. The UI routes the new type
by adding `run-incomplete` to `SYSTEM_ERROR_TYPES` in cards.tsx.

## How the float and the durable entry de-duplicate

Already wired, just now exercised for run-incomplete too:

- The poll merge (`useChatSync` ~line 1500) collects `persistedErrorRunIds` from
  `m.system?.data?.runId` and DROPS any client float whose `error:${runId}`
  matches -- so the live float is replaced by the durable entry on the next
  fetch.
- The POLLED-status float (activity/status `failed`) needed a second guard: it
  re-injects on every poll regardless of runId. New
  `historyEndsWithFailureSystemEntry(msgs)` -> the float suppresses itself once
  the transcript tail is a failure system entry. Fold this into the existing
  `historyEndsWithAssistantText` as `historyEndsResolved` and pass it where
  `repliedInHistory` was passed.

## Close button: floats only

A close (X) goes ONLY on the transient float, via a `dismissible` prop that
`parseSystemEventCard` passes and `SystemNoticeCard` does NOT. A persisted entry
is a durable record; a dismiss there would just reappear on reload, so it gets no
button. Rule: dismissability tracks float-vs-durable, not the card component.

## Perf: tail-read the idempotency check

`appendSystemEntry` -> `transcriptHasIdempotencyKey` used to `readFileSync` the
WHOLE transcript on every call -- and in a failure loop that's one whole-file
read per failed run (the overloaded-loop case already paid this for its durable
entries). Now it reads only the trailing 1 MB of large transcripts (whole file
when smaller). **Safe because every appendSystemEntry key is run-scoped**
(`${runId}:system-error` / `:model-fallback` / `:gateway-restart`,
`tool-guard:${runId}`), so a duplicate is always written by the same run that is
retrying/double-firing and sits within a few entries -- never a megabyte back.
5 call sites, all run-scoped; 1 caller of the helper. Test:
system-entry.idempotency.test.ts.

## Gotchas for next time

- `appendSystemEntry` does TWO whole-transcript reads per call by default: the
  idempotency scan (now tail-bounded) AND `SessionManager.open` (parses the
  transcript to chain parentId). The second is unavoidable without touching the
  writer; the first is now cheap.
- Non-forwarded system entries (forwardToModel false: context-overflow,
  run-incomplete) still appear in the UI `chat.history` fetch -- forwarding only
  filters the MODEL wire (pi-embedded-runner), not the UI read. So the UI sees
  and renders them; the model does not.
- The UI history fetch is windowed (`HISTORY_FETCH_LIMIT` = 175), so persisting
  one entry per failure does not cause a full-page read on the client side.
