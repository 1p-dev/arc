# A yielded command no longer splits the reply into cards

Operator, 2026-09-06, with a screenshot of four assistant cards in a row, each a one-line status sentence with its own "N steps · model · tokens" footer: "why is this thread showing stuff in this way now".

## Cause

The agent ran commands with `yieldMs`. Each yield ends the model's turn (the model closes with a plain sentence such as "The metadata query is running again"), and when the command finishes the runtime writes a typed system entry (`openclawSystem.type = "exec-event"`, provenance `internal_system`, stored as a user-role row) and resumes the agent in a new turn. The UI hid the entry but treated it as a card boundary in both merges (`mergeConsecutiveAssistant` and the streaming `mergedMessages`), so every resumed turn became its own card.

## Fix (lane/fix-exec-yield-one-card)

`isExecResumeEntry` in message-converter.ts keys on the typed meta, never on the "[system]" text. The streaming merge skips such rows when looking for a boundary; the converter folds them into the preceding assistant row before the assistant merge (`collapseExecResumeEntries`, the tools-load collapse pattern: seqs into `coveredSeqs` only). One operator turn is one card again, the resumed turns marked as further messages (the light rule). Other system entries are untouched.
