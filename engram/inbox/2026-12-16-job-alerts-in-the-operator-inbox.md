# Job alerts in the operator inbox: one entry per job or task, and the traps in reusing the dedupe key

**Date:** 16 Dec 2026
**Scope:** `runtime/src/jobs/orchestrator/job-inbox-entry.ts`, `attention.ts` (`alertOperator`), `agents/tools/jobs/task-fail.ts`, `agents/tools/jobs/run-complete.ts`, `channels/operator/registry.ts`

## What it does

The three job writers that posted "needs you" only to the job mailbox (a failed task, an orchestrator alert, a job closed dirty) also write an inbox entry through `postJobInboxEntrySafely`. The mailbox write comes first and never depends on the inbox. Entries are from source `job`, with no reply target, and at `low` or `normal` urgency only.

- Key: `job-alert:<jobId>`, or `job-alert:<jobId>:task:<taskId>` for a task's own alert. The orchestrator's unhandled-failure alert passes `taskId`, so it lands on the same entry as that task's `task_fail`.
- Information (`notifyOperator`, `kind:info`): a failed task, a dirty close, the dirty-terminal tick and "could not start".
- Ask (pending, `open_path` "Open job" button, marked unread): only alerts that park the job until the operator acts (resume budget spent or blocked, no runnable run). Pass `alertOperator(job, msg, { waitsOnOperator: true })`.

## Why it is built this way

- `askOperator`'s `dedupeKey` only covers **pending** rows (unique partial index `idx_operator_requests_pending_dedupe`). An information entry is closed at once, so it never deduplicates by itself. `findOpenOperatorEntryByDedupeKey` finds a pending row by that index, else an **unread** info row through `idx_operator_requests_unread_notices`. Neither scans the table. A read entry is never matched, so the next alert after he reads one is a new entry. This was accepted by the plan owner: one new entry per read cannot flood the inbox.
- `updateOperatorQuestionText` refuses anything not pending. `allowUnreadInfo: true` is an opt-in that also lets it update an unread info entry. Every other caller is unchanged.
- An ask is never downgraded. An info alert over an open ask updates the ask in place. An ask over an unread info entry marks the info read and writes a new pending ask. Urgency on an update is only raised, never lowered.

## Traps

- `notifyOperator` with a `dedupeKey` that names a **pending** row gets `deduplicated` back from `askOperator`. It must not then cancel that row as "notify_only", which would close someone's open ask. It now returns early.
- Two concurrent info writes for one key both find no open entry. The first inserts a pending row that is closed a moment later, so the second's `INSERT OR IGNORE` deduplicates into it, and its text is silently lost. `postJobInboxEntry` serialises writes per key in-process to stop this. The test that calls the helper three times at once and expects the last title is the one that catches its removal; three `alertOperator` calls at once do not, because their mailbox writes stagger them.
- An open job ask is not withdrawn when the job is resumed or closed from chat. It stays until the operator opens or dismisses it.
