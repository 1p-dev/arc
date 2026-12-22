---
created: 2026-03-26
updated: 2026-03-26
---

# Run Concurrency Lost-Update Bug

Race condition in job orchestration: concurrent `run_create` calls (e.g. 33 chapter runs in batches of 10) silently dropped most runs, with only the last writer's changes persisting.

## Root cause

All run mutations followed a read-modify-write pattern:
1. `listRuns(jobId)` -- read all runs from SQLite
2. Mutate the in-memory array (push, update status, etc.)
3. `saveRuns(jobId, runs)` -- DELETE all rows for the job, re-INSERT from snapshot

Concurrent calls each read the same snapshot, apply their own change, and the last to commit wipes everything the others wrote. Classic lost-update problem. The same pattern existed in `saveJob` for the `jobs.runs` JSON array -- concurrent appends lost entries there too.

## Fix

### Atomic single-row operations (the jobs store)

- `insertRun(run)`: INSERT a single row without touching existing rows
- `updateRun(runId, fields)`: UPDATE specific fields on one row
- `appendJobRunId(jobId, runId)`: atomic `json_insert` to append to the job's runs JSON array, with dedup check

These replace the delete-all/re-insert pattern for all single-run mutations.

### Per-job async mutex (jobs/orchestrator/job-mutex.ts)

`withJobLock(jobId, fn)` serialises async work per job ID. Used for operations that still need read-modify-write: dedup checks, dependency validation, status transitions affecting multiple runs.

The lock table is ONE per process, held on `resolveGlobalSingleton(Symbol.for("player-one.jobs.orchestrator.job-locks"))`. The gateway owns the module and the plugin reaches it through `player-one/plugin-sdk/player-one-jobs-orchestration`, which the plugin loader evaluates a second time: a module-scoped Map would give each graph its own table, both callers on one job would acquire "the" lock, neither would wait, and the interleaved read-modify-write is the lost update this module exists to prevent. `jobs/orchestrator/job-mutex.plugin-graph.test.ts` proves the sharing in both directions.

## Result

`saveRuns` (the bulk delete-all/re-insert) now has zero callers. All mutations go through atomic operations or are protected by the per-job mutex.

## Scope of changes

New: `runtime/src/jobs/orchestrator/job-mutex.ts`. Changed: the jobs store (now `runtime/src/jobs/store/tasks.ts` and `runs.ts`), `run-create.ts` (primary fix), `job-run.ts`, `run-start.ts`, `run-complete.ts`, `task-add.ts`, `job-close.ts`, `job-status.ts`, `job-create.ts`, `index.ts` (RPC handlers).

## Follow-up

RPC handlers in `index.ts` duplicate logic from tool files. Should centralise so RPC handlers call tool functions directly, eliminating dual code paths. See also [gateway method/tool duality](gateway-method-tool-duality.md).

## History

- 2026-03-26: Diagnosed and fixed; triggered by 33-chapter batch job losing runs
