# The trim of old tool results is removed; only the cap on one oversized result stays

**Date:** 2026-11-11. **Decided by the operator** in the compaction session: "we absolutely do not want that happening (the tool trim)", then "yes remove the trim if you can keep the exception - we need it removed anyway". Decision and task: an internal plan ("Old tool results are not replaced to make a request fit") and an internal task.

## What it was

`runtime/src/agents/pi-embedded-runner/tool-result-context-guard.ts` runs in `transformContext` before every provider call. Above 90% of the model's window it replaced the oldest tool results with `[compacted: tool output removed to free context]`, in one pass, down to 54% of the window, and resent that cut byte for byte afterwards. It came with the OpenClaw code (in the tree at the vendoring commit of 2026-06-11), was reshaped after #783 (2026-09-24) and made durable across runs and restarts after #82 (2026-11-03).

Why it went:

- Each trim rewrote messages deep in the history, so the provider's prefix cache was lost from the first replaced result.
- The agent lost those tool results with only a placeholder left, and no summary of them.
- It fired before a compaction would, so a tool-heavy session was trimmed at 90% instead of compacting. On 2026-11-03 it replaced 751 results in the operator's own chat at 991k of a 1M window.
- The September record listed "hand over to managed compaction before the guard acts" under things not done and called it the operator's call. It was never put to him as a decision until 2026-11-11.

## What the guard does now

- It caps a single tool result larger than one character per window token (minimum 1,024 characters): the head is kept and `[truncated: output exceeded context limit]` ends it. This was already the guard's first step, about 70 lines, and is unchanged. The cap reads only the result and the window, so the same result is the same bytes on every call.
- It reports the estimated size of the request through `onContextEstimate`, which the compaction warning monitor and the scheduler read. That is unchanged.
- It replaces nothing else. A request that does not fit goes out whole, the provider refuses it, and overflow recovery compacts.

## What was deleted

- The trim position, its session-keyed map, the cut key, the request projection and its calibration anchor, and the `[context-guard] trimmed ...` log line.
- `context-guard-cut-entry.ts` and its test: the `player-one.context-guard-cut` custom transcript entry is no longer written or read. Entries already in transcripts are inert custom entries; nothing reads the type.
- The guard's `model`, `charsPerToken`, `fixedPromptTokens`, `sessionId` and `loadPersistedPosition` parameters, and the two hunks in `run/attempt.ts` that passed them and persisted the cut.
- The placeholder's mention in the subagent prompt (`subagent-announce.ts`, rule 6) and the shakedown check row 0924.3's "no `[context-guard] trimmed` line" clause.

## Effect on live sessions

A session that held a remembered trim sends its history whole on its next call. That is one cache miss, and if the whole history no longer fits, one provider refusal followed by a compaction.

## Tests

`tool-result-context-guard.test.ts` pins the rule: "sends a request over the window whole" (a table of shapes), "keeps every earlier result whole while a chat grows past the window call by call", and the cap's cases (one oversized result is cut and marked, its neighbours stay whole, the cut is the same bytes on every call, details never count). The #783 and #82 suites went with the rules they pinned.

## Found on the way, not changed

- **A second trim existed and was on by default for Anthropic; the default is removed in a follow-up commit the same day.** `applyContextPruningDefaults` (`runtime/src/config/defaults.ts`) set `agents.defaults.contextPruning.mode` to `cache-ttl` with a one-hour TTL when the instance's default auth was Anthropic. The context-pruning extension (`runtime/src/agents/pi-extensions/context-pruning/`) then trimmed old tool results once the cache had expired, softly above 30% of the window and to `[Old tool result content cleared]` above 50%. It lost no live cache, since it acted only after the TTL, but it still removed tool results without a summary. The operator's answer ("1 agreed", relayed by the arc coordinator session on 2026-11-11) was to stop switching it on by default. The applier is now `applySentryDefaults` and sets only the sentry defaults; pruning runs only where an operator sets `agents.defaults.contextPruning.mode` explicitly, and the extension itself is unchanged. **Correction, same day:** the change does not reach an instance whose stored config already holds the old default. This note first said the default "was applied at load and never written to the stored config"; that is true of the current writer only. An older writer persisted materialised defaults into `1p.json` (`runtime/src/config/io.write-defaults.test.ts`, #6070, #454), and the dev host's stored `agents.defaults.contextPruning` is exactly `{"mode": "cache-ttl", "ttl": "1h"}`, in every backup back to 2026-10-18 (read through `config.get` by the arc coordinator session after rolling `bcbc5398ce`). So the dev host still prunes and still appends `player-one.cache-ttl` entries, and any instance an old build wrote most likely does too. Whether a one-time migration removes a stored copy that equals the old default exactly is an open decision for the operator (an internal plan, "Is a stored copy of the old trim setting removed from every instance?"). What the change does prove is in `config.pruning-defaults.test.ts`: a clean config with an Anthropic sign-in loads with no `contextPruning`. With pruning off, the `player-one.cache-ttl` transcript entry is no longer appended either: only the pruner read it.
- **A third, last-resort truncation** sits in overflow recovery (`run.ts`, `truncateOversizedToolResultsInSession`): when a compaction cannot reduce the context and a single tool result exceeds the window, it truncates that result in the session. It is the same single-oversized-result case as the cap and was left alone.
- `PreemptiveContextOverflowError` in the guard's file is never thrown, and `allowProviderOverflowConfirmation` is a compatibility parameter nothing reads. Both predate this change.
