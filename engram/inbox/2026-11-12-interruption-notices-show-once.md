# A restart mid-reply drew three things; the chat now draws one line

Operator, 2026-11-12, looking at a main chat on dev-host after a deploy restarted the gateway mid-reply: under one reply the chat showed a "Stopped attempt" card (footer "1 step, opus 5.5, 4.6k in, 3 out, 98% cached"), then "The installation stopped mid-response ...", then "The runtime restarted mid-response, the agent is aware of the situation", and the new reply began. His words: "Are 3 necessary - I realise what's happening here - but maybe if there are 2 in a row then we just show the latest one?"

## What the three are

The transcript (dev-host, `main` agent, 2026-11-12 01:03 UTC) holds these rows in order:

1. An assistant row with `stopReason: "aborted"`, holding a thinking block and a tool call the stop cut off, and no text. It has `failedAttempt: { reason: "aborted" }` on the wire, which draws `FailedAttemptNotice` ("Stopped attempt") over an empty body. The row has 3 output tokens.
2. A user-role typed entry, `playerOneSystem.type` `gateway-restart`, `data.interruptedBy: "stop"`, key `<runId>:gateway-interruption:<restartId>`. It is the drain's note, written by `noteGatewayInterruptedRun` in `runtime/src/gateway/active-runs.ts` within milliseconds of the abort. The chat reads it as "The installation stopped mid-response".
3. A user-role typed entry of the same type with no `interruptedBy`, key `<rootRunId>:gateway-restart:<restartId>`, written about sixteen seconds later by the next boot (`recoverInterruptedRuns`) as the input of the resumed turn. The chat reads it as the older "The runtime restarted mid-response, the agent is aware of the situation".

Rows 2 and 3 are one interruption written twice, on purpose: same `runId`, same `restartId`, same `interruptedAt`. The keys differ because a system-entry turn whose key is already in the transcript is a duplicate and never calls the model (`gatewayInterruptionNoticeIdempotencyKey`), and the model-facing text of the first says "if a restart notice follows it, the instance is running again and you continue as that notice says". The agent needs both. The runtime was not changed.

## What the chat does now (display only)

`ui/src/lib/interrupted-turn-rows.ts`, called from `convertToThreadMessages` before the rows are folded into timelines:

- Of interruption notices that sit next to each other, only the latest is drawn. The family is the one entry type `gateway-restart`, whatever cause its data carries (stop, restart, recovery stopped, resume expired, no cause). Next to each other means nothing that draws sits between them: a message of the conversation, a divider or a notice of another kind parts them, and a row that draws nothing does not. The dropped rows' sequence numbers move onto the kept one.
- A failed or stopped attempt with nothing to read (thinking, a cut-off tool call, whitespace) has its content emptied, so the existing rule for an empty failed row applies: it folds into the answer that follows with its usage kept, or draws nothing. A fragment with words, a finished tool call, an image or a file keeps its card. Both reasons (`aborted` and `error`) are treated alike.

The agent's view is untouched; the rows stay in the transcript and on the wire.

## Round two (same day, coordinator, on the operator's rule "if there are 2 in a row then we just show the latest one")

"In a row" is as the operator sees it, so two things were added:

- The "Response interrupted" badge with reason `gateway_restart` (type `abort`, the closer the next run writes) is in the family; `isGatewayRestartAbort` in `ui/src/lib/abort-notice.ts` owns the test. An abort for any other reason, or a legacy closer with no reason, is not collapsed.
- An entry the chat draws nothing for does not part two notices. `ui/src/lib/system-entry-visibility.ts` (`isHiddenFromOperator`) now owns the card's three unconditional "draws nothing" checks (surface presence, the voice interruption duplicate, the share wake), and both `SystemNoticeCard` and the converter read it. The converter's own test for a row that draws nothing (`convertMessage` returning null) does not cover them, because they convert fine and only the card drops them.

## Round three (same day, after roll 24 on dev-host)

Chat `0a0b705d` still drew "installation stopped" and "runtime restarted" in a row: a `sidekick-mode-changed` entry (a Sidekick reconnecting during the restart) sat between them, has no card, and was not on the hidden list. `ui/src/lib/system-entry-visibility.ts` now has `ENTRY_TYPES_WITH_NO_CARD`, the 20 types the card dispatch has no branch for (found by calling `SystemNoticeCard` as a plain function for every type in the runtime's `SYSTEM_ENTRY_MEMORY_POLICY` and keeping the ones that fall through and are not named in `cards.tsx`), and `drawsNothingForOperator` (the deliberate hides plus that set) is what the converter asks.

The converter could not ask the dispatch itself. `SystemNoticeCard` is a pure function (no hooks), so calling it works, but it lives in the 2,000-line `cards.tsx` with 38 imports (router, gateway and query hooks, the model picker). The converter is a library the sync code loads, and the one production call site, `AgentRuntimeProvider`, would have had to import the card module and pass a probe in, with a second path for tests. `SystemMessage` also draws `engram-session-context` outside the card, so the dispatch alone is not the whole answer. The list is pinned the dangerous way round: `system-notice-visibility.test.tsx` renders the card for every type in it, so a type that later gets a card fails. A type missing from the list only costs the old behaviour, two notices around an invisible entry.

The reply footer's popup no longer says a `tools_load` re-reads the prompt uncached (`6478fd8d8a` made that untrue); the clause is gone.

## Left open

- A new typed entry with no card is not on the list until someone adds it, and until then two notices around it both draw. Types whose card can return nothing on bad data (`a2a-transfer`, `a2a-delivery-failed`) and the catch-all `system-notice` are deliberately off the list.
- A stopped fragment's own tokens are lost from the footer when nothing follows it to absorb them. The 3 output tokens here were not worth a place on screen; a long thinking block that was cut off would be.

## Curation follow-up

Obvious related nodes: an internal note, an internal note, `engram/inbox/2026-11-11-interrupted-notice-marker-and-time.md`.

This was a focused capture during active work, not a complete memory reconciliation. A later Sleep or inbox-processing run may find other affected nodes through its normal Fold-first reconciliation.
