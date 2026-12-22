> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Transcript readers no longer call a typed system entry the operator's (2026-09-29)

Lane `{ter}` (typed-entry-readers), branch `lane/typed-entry-readers` from `d1230b5b8`. Found by lane `{tao}` (trailing-append-only, #888), whose persisted `agent-turn-context` copies would have made it much worse: one copy lands after the operator's message whenever the trailing context changes.

## The defect

Typed system entries (Sidekick lines, conversation-mode changes, notices, job completions, the trailing context) are stored as `role: "user"` transcript rows with `provenance.kind = "internal_system"` and `openclawSystem`. Six readers went by role alone, so they filed every entry under the operator and counted it as a turn: memory indexing wrote "User: [system] Sidekick on ... switched to Full access", `session_digest` put it under "### Operator", usage stats took a Sidekick line that landed in a fresh chat as the session's label, and the reset-stub finder counted a mode change as a real turn, so a blank stub holding one was never found. `sessions_history` was already right: it labels an entry `System:<type>` and shows it only in summary, `includeSystem` or json formats.

## The one predicate

`isTypedSystemEntry(message)` in `runtime/src/sessions/system-entry-reader.ts` answers for every shape an entry takes: as stored (`openclawSystem`, any object, so a type an older catalogue knew still counts), as the gateway reader surfaces it (`__openclaw.system`, which is what `chat.history` returns), as converted for the model live or after a reload (the adapter deletes `openclawSystem` and stamps `internal_system` provenance), and a platform row with that provenance and no type (a `tools_load` or fallback continuation). A flow's message is the exception and stays conversation (#770). `systemEntryLabel` gives `System:<type>` or `System`. `sessions_history`'s `isSystemHistoryMessage` and `historyMessageLabel` now call these, so every reader agrees with it by construction.

It depends only on the existing typed-entry shape, not on `{tao}`'s `isAgentTurnContextMessage` or its `openclawAgentTurnContext` wire stamp, so the two lanes merge in either order. A persisted `agent-turn-context` copy carries `openclawSystem` on disk (`buildAgentTurnContextEntry` is `buildSystemEntryMessage`), and a converted one carries `internal_system` provenance, so both are covered without the new stamp.

The predicate lives apart from `sessions/system-entry.ts` because it needs `input-provenance.ts` for the flow rule, and importing that into the catalogue added `input-provenance.ts` and `remote-author.ts` to the vault seam's graph (3540 against the 3538 budget; vault reaches the catalogue through `test-harness/server.ts` and `system-message-context.ts`). Those modules are not needed there, so the fix was the split rather than a budget raise. The catalogue keeps no runtime imports.

## The memory policy, per type

`SYSTEM_ENTRY_MEMORY_POLICY` in `sessions/system-entry.ts`, beside the catalogue, `satisfies Record<SystemEntryType, "keep" | "omit">`, so a new type fails the type-check until it is classified. The readers that carry a chat outside itself (memory index, session-memory hook, `session_digest`, a reminder's recent context) keep an entry only when `isSystemEntryKeptInMemory` says so, labelled `System:<type>`; they drop the rest. Unknown types and untyped platform rows are dropped.

- keep (durable facts): `mode-change`, `sidekick-mode-changed`, `connection-status`, `job-completion`, `job-cancelled`, `timer-callback`, `operator-request`, `a2a-pair-approved`, `a2a-pair-revoked`, `a2a-chat-joined`, `audio-transcript-ready`, `prepared-agent-task`, `prepared-agent-result`.
- omit, model-only context: `agent-turn-context`, `team-chat-guidance`, `engram-session-context`.
- omit, a run's weather: every error and limit type, `run-incomplete`, `model-fallback`, `model-refused`, `abort`, `gateway-restart`, `compaction`, `compaction-warning`, `tool-guard`, `tool-call-recovery`, `cli-watchdog`, `acp-progress`, `session-input-failed`, `resource-pressure`, `disk-safeguard`, `fold-unindexed`, `scheduled-task-alert`, and the catch-all `system-notice`.
- omit, steps on the way to remembered work: `job-cancelled-stop`, the three approval types, `connection-setup`, `exec-event`, `notification-event`, the two browser hand-offs, `prepared-agent-attachment` (untrusted source, not a fact), `onboarding-kickoff`, `storage-cleanup-requested`, `a2a-pair-requested`, `a2a-delivery-failed`, `a2a-transfer`, `a2a-undelivered`.

## Per reader

- Memory indexing (`memory/session-files.ts`, `buildSessionEntry`): kept entries indexed as `System:<type>: ...`, the rest left out, `lineMap` still exact.
- Session-memory hook (`hooks/bundled/session-memory/transcript.ts`): the same, and a dropped entry no longer takes one of the 15 window places.
- `session_digest`: kept entries under `### System:<type>`, never under `### Operator`; the message count counts what it kept.
- Cron reminder context (`agents/tools/cron-tool.ts`): kept entries as `- System:<type>: ...`, never `- User:`. The `chat.history` limit is unchanged (a test pins it at 10), so dropped entries still use up window.
- Usage stats (`infra/session-cost-usage.ts`): the discovery label comes from the first real operator message; entries count as neither user nor assistant messages, overall or daily. They still anchor the latency of the reply after them, as before, because a timer callback or a job completion starts a turn.
- Reset-stub finder (`agents/tools/sessions/session-recovery.ts`): entries are never turns.

## Deliberately not done

- `loadSessionLogs` in `session-cost-usage.ts` still returns entries as `role: "user"`. Its `SessionLogEntry.role` union has no system value, and `sessions.usage.logs` has no UI consumer today.
- Usage `firstActivity`, `lastActivity` and `activityDates` still include entries, so a Sidekick line written into an idle chat extends its activity range.
- Other user rows that are not the operator (a remote peer, a coding harness over MCP, an app on the API, a flow) are still labelled `User` or `Operator` by these six readers. `historyMessageLabel` already names them; making the readers use it is the next step of the same kind.
- `gateway/session-utils.fs.ts` keeps its own `internal_system` checks for titles and previews, and `{tao}` adds another (`isInternalSystemEntry`). Both could call `isTypedSystemEntry` once both lanes are on main.

## Verification

Shared fixture `runtime/src/test-helpers/typed-entry-transcript.ts` (real `buildSystemEntryMessage` entries: a Sidekick line and a mode change before the operator's first message, the trailing context after each operator message, a notice, a job completion, a `tools_load` continuation). One test per reader, each run against the old reader files (copied aside and restored) and failing there: 7 red of 7. Predicate tests in `sessions/system-entry-reader.test.ts`; the policy's exhaustiveness in `sessions/system-entry.test.ts`.

## Current retrieval

- an internal note
- an internal note
