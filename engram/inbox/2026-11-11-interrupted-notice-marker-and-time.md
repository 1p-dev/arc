# The "Response interrupted" badge reads a marker, and the closer states a time

Two operator rulings on 2026-11-10. On the web chat's badge: "please also fix this ui, it's ugly - the text has lots of -- and it's uneven and complicated". On the entry: "response interrupted should carry time", after a live test in which a gateway restart left a closer with no time and the agent guessed when the restart had happened.

## What was wrong

`AbortNoticeBadge` (`ui/src/components/assistant-ui/thread/cards.tsx`) drew `Response interrupted`, an em dash and a reason parsed out of the notice's bracketed text. For an interrupted turn that text is the closer the embedded runner writes for the model (`runtime/src/agents/pi-embedded-runner/run/interrupted-turn.ts`), so its instruction ("check whether its request was completed and finish anything still outstanding") reached the operator word for word. The closer is written when the next run starts, which can be much later than the interruption, and it said nothing about either time.

## What is true now

- Both writers of an abort notice put a typed marker on the row, built by one function, `buildAbortNoticeSystemMeta` in `runtime/src/agents/abort-notice.ts`: `playerOneSystem.data.reason` and, when recorded, `data.interruptedAt` (epoch milliseconds). The Stop path (`chat-abort-persistence.ts`) writes its `AbortReason` and the moment the stop was asked for (`queuedAt`). The closer writes `gateway_restart` when a `gateway-restart` entry sits between the unanswered message and the closer, else `run_ended`.
- The chat composes its line from the marker in `ui/src/lib/abort-notice.ts` (`readAbortNotice`): `Response interrupted: <clause>`, lower case, no full stop, one clause per reason, and nothing after an unknown reason. The time sits in the notice's end slot as a clock time (`formatClockTime` in `thread/utils.ts`), not a relative one, because the badge is a live region and a ticking "3m ago" would be announced again every minute.
- The reasons, the two field names and the closer's rollup key cross the wire. `runtime/src/agents/abort-notice.ui-parity.test.ts` runs the UI's reader over everything the runtime can write.
- A closer stored before the marker existed carries only `rollupKey: "interrupted-turn"`; the chat reads that key and shows `the run ended before a reply`. A row with no marker at all (text alone) shows a one-sentence reason from its text and drops anything longer, so the old closer's prose never shows.
- The closer's text for the model now reads `[Response interrupted at <time>: the gateway restarted before the previous run replied. The user message above may not have been acted on. Check whether its request was completed, and finish anything still outstanding.]`, with the time in the per-turn time line's form (`formatAgentRequestTime`, the operator's zone through `operatorTimeZoneForTurn`, else UTC). The Stop path's text for the model is unchanged: it had neither fault.

## Where the time comes from

The time the run was cut off, when the transcript recorded it, and otherwise an honest statement that it was not recorded. The closer walks back from the leaf to the unanswered message, and on that walk reads `data.interruptedAt` from a `gateway-restart` entry only if the entry also carries `interruptedBy`. That field is set only by the abort side (`noteGatewayInterruptedRun` in `runtime/src/gateway/active-runs.ts`), which writes the entry as the stop happens. The boot sweep's entry leaves `interruptedBy` out, and its `interruptedAt` is `marker.interruptedAt ?? marker.startedAt`: after a crash it is the run's start, which is not when the run ended. When no observed time is found the closer says "The time it was cut off was not recorded; this notice was written at <time>, when the next run started", and the chat shows the row's time as "noticed 2:10 PM".

## Left open

The boot sweep's entry cannot say whether its `interruptedAt` was stamped by the drain or is the run's start, so a true stamped time is treated as unrecorded when the drain's own notice was lost at shutdown and only the boot entry reached the transcript. One field on that entry's data (in `buildGatewayRestartInput`) would let the closer use it. Not done here: `active-runs.ts` is on the shutdown path another session was changing.

`ui/src/lib/llm-error-classifier.ts` still has its own pattern for the notice (`extractAbortReason`). It is reached for error text, not for these rows, and was left as it is.

## Curation follow-up

Obvious related nodes: `engram/concepts/projects/chat-synthetic-message-cards.md` (the abort badge), an internal note (the entries the closer reads), an internal note, an internal note (abort reasons).

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
