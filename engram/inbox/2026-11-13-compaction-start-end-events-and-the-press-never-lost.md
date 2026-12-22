# A chat hears each compaction start once and end once, and a press during a turn is never lost

**Date:** 2026-11-13. For the chat settings modal's "Compact now" (session compaction strategies plan, task 5.7), before the 4.0.25 tag. An independent review of the modal found the UI could not tell when a compaction ended or failed.

## What was wrong

- `chat.compact` answers `started` the moment `requestSessionCompaction` latches (`onStarted`), and its real outcome is dropped by the answer-once guard. That is by design, since a compaction takes minutes, but nothing else carried the outcome.
- `chat.compaction.start` and `.end` came only from the session-index plugin's `before_compaction` and `after_compaction` hooks (`sessions/session-index-hooks.ts`), which `compactEmbeddedPiSessionDirect` fires around storing the summary. Through the cache-reusing call, start came after the minutes-long call and end milliseconds later. End fired on success only. A skip, a failure, or a run that only compacts and made nothing published no end. A compaction started by the trigger, idle or the agent never showed as running.

## What it is now

- **`agents/compaction-activity.ts`** keeps one announced episode per session (a global singleton map) and publishes through `emitChatCompactionStart` and `emitChatCompactionEnd`. Start payload: `{ sessionKey, episodeId, requestSource?, autoCause? }`. End payload: `{ sessionKey, episodeId, completed, benign?, reason? }`. The entity id is the canonical key from `canonicalSessionKeyForBroadcast`.
- **A request's episode is held by the request.** `latchCompactionRequest({ origin })` opens it, and `releaseCompactionRequest(sessionKey, outcome)` in `requestSessionCompaction`'s finally closes it with `activityOutcomeOf(outcome)`, or as `failed` when the request threw. Edges never close it, because a declined call can write `skipped` or `failed` and then the fallback compactor writes `running` again for the same episode.
- **Any other episode** opens at its first `requested` or `running` edge in `recordCompactionEdge`, or at the attempt's call signal (`openCompactionCallSignal` records a `running` edge with id `<runId>:cache-call`), and closes at its first terminal edge (`compactionEdgeOutcome`). Later edges under another id, such as the executor's `<runId>:<diagId>` after the call signal, are the same episode: the end names the start's id.
- **Backstops:**
  - `compact.ts`'s finally closes an episode it opened under its own `compactionOperationId` and never closed (`ended_without_outcome`), for example when the status write failed.
  - `openCompactionActivity` ends as `interrupted` any announced, unheld episode whose latch has gone before it opens the next.
- **Pi's own compaction** (`pi-embedded-subscribe.handlers.compaction.ts`) announces from `appendDurableCompactionStatus`.
- `isNeedlessCompactionSkip` (`compaction-status.ts`) is the one owner of which skips mean "not needed": `undefined`, `no real conversation messages` and `no_real_history`. It feeds both the skip text and `benign`.
- The session-index hooks no longer publish either event. `after_compaction` still updates the session index, the usage cache and `session_index.updated`.
- `chat.compact` answers a chat with no stored session `{ status: "not_compacted", reason: "no_session", benign: true }`, and publishes nothing.

## The press during a turn

- `offerRunCompaction` puts `user_requested` (or the agent's `agent_requested`) on the attempt's scheduler. A turn that ends normally compacts it in the run, as before (run.ts's in-run block).
- It was lost when the turn aborted, hit a prompt error, ended on an error reply without a pause, or retried through `continue` (a fresh attempt has a fresh scheduler).
- Now run.ts keeps `unservedAskedCompaction` from each attempt's `playerOneCompactionRequest`, clears it when the run compacts or queues the end-of-turn trigger, and in the run's outer finally queues a run that only compacts behind the turn through `queueEndOfTurnCompaction({ askedBy: "user" | "agent" })`. The queued run keeps the asker's source on its `requested` entry and in its fallback compactor. Its start comes when it latches, and its end comes from its request's finally.
- What the UI sees for a press with a turn running: `chat.compact` answers `joined_turn`. A start comes either when the turn reaches its seam (the call signal) or, if the turn ends first, when the queued run latches straight after. Either way exactly one end follows.

## Review fixes (the same day)

- **A refusal is not "nothing to compact".**
  - `compactWithFallback` marked every ok-but-not-compacted compactor result `benign`. That included `base_prompt_exceeds_model_window` and `keep_recent_consumed_history`, so "Compact now" on a chat whose fixed prompt exceeds the window read as a quiet skip while the chat's card said it could not be compacted.
  - Now such a result is `declined: true`, and it is `benign` only when `isNeedlessCompactionSkip(reason)`. The end event carries `declined` and the refusal's `reason`.
  - `/compact` stays quiet on `declined`, since the compactor's own skipped entry words it in the thread.
  - Refusals a retry will not fix: `base_prompt_exceeds_model_window`, `newest_turn_exceeds_model_window`, `keep_recent_consumed_history`, `summary_request_overflow`, and the safeguard's "no compaction model resolved" and "no API key for the compaction model".
- **One episode per chat, whatever the key's spelling.**
  - The announced map is keyed by the canonical broadcast key.
  - It was keyed by the key as given. A run that only compacts, writing its edges under another spelling of the latched key, announced a second episode, and its cache call's skip ended it before the request's real end.
  - Each entry keeps the spellings its openers latched under, for the check that an unheld episode was left open.

## Gotchas

- `vi.fn(async ({ episodeId }) => ...)` inside a `Partial<Deps>` override does not take the property's type, so the parameter is implicitly `any`. Pass the generic: `vi.fn<Deps["runCompactOnly"]>(...)`.
- `mockedCompactDirect` in the run harness is the context engine's `compact`. Its arguments carry the executor's parameters under `runtimeContext`, so `requestSource` sits there and not at the top level.
- The worktree guard refuses a Bash command with a long heredoc or several `git` invocations it cannot verify. Use the Edit tool, and split git commands.
- An asked-for compaction served in the run at a normal turn end still holds a channel's final reply until it is stored, as the trigger's did before it moved to the queue. Moving it to the queue too is a later choice.

Related: `engram/inbox/2026-11-13-compaction-settings-read-and-report-facts.md`, `engram/inbox/2026-11-12-compaction-outside-a-live-turn.md`.
