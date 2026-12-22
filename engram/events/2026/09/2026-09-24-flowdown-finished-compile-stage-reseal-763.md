> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A finished Flowdown compile stage survived a live-run re-seal (#763)

`flow_compile_dispatches` holds one row per (job, stage), naming the task the stage was dispatched to. Nothing releases the compiler row when that task completes: the single-compiler rule holds for the whole seal, and only a re-seal clears it. A re-seal of a terminal run (`job_run`, mode `clear-stages`) did clear it. A re-seal of a live run (`job_run` with `supersedeActiveStage`, or the `job_provide_input` refresh, mode `refresh-active-stage`) refreshed every stage onto the new seal, including a compiler stage whose task had been done for weeks.

The loop that followed on a customer instance (2026-09-18 to 2026-09-20, reported as "the first acceptance rejects a claimed compiler task as inactive"):

- `task_spawn_worker` refused a fresh compiler with "already dispatched ... Resume that worker". The coordinator had the finished worker session self-claim a new compile task instead. A self-claim does not move the worker-ledger row (one row per `workerSessionKey`, UNIQUE), so the row kept naming the old task.
- `flow_build` resolves the lane from the reservation and the ledger row, both still the old task, so it refused with "The reserved compile task is done, not claimed" and a `task_retry` remedy. The coordinator retried the task the session held, which the gate never reads. Seven claim, fail and retry cycles over two and a half days.
- Nothing completed the claimed task. The "done" in the refusal was the old task, completed legitimately 19 days before. The triage audit's reading ("only task_complete sets done, so something completed the claimed task") was a wrong premise, because the refusal named no task id.

Fixed on `lane/t763` (e99426d05): a refresh-mode re-seal clears a compiler stage whose task is done or missing (`isFinishedFlowdownCompilerTask` / `clearFinishedFlowdownCompilerDispatch` in `runtime/src/flowdown/compile-dispatch-registry.ts`, called from `replaceFlowdownJobWorkflow`). Planner stages are never cleared this way: a complex compile is dispatched on the planner's done stage. `flow_build` now names the reserved task and any other task the session holds, offers a fresh stage for a done task, and logs `reservedTask` and `heldTask` on the refusal. `task_spawn_worker` says a finished stage needs a re-seal. Tests: the two `#763` cases in `platform-tests/unit/flowdown-job-preflight.test.ts`.

Diagnosis recipe that worked, read-only on the tenant, as `node` with `sqlite3 -readonly` on `/data/state/jobs/orchestration.db`: the task row (status, claimedAt, completedAt, sessionKey), `activities` and `task_sessions` for that task (kind, role, agent, sessionKey, timestamps; never `message`), `job_worker_runs` by `workerSessionKey` (its `taskId` is the task it was SPAWNED for, not the one it holds), and `flow_compile_dispatches` for the job (`reservedAt` is re-stamped by every refresh, so it dates the last re-seal). The mismatch between the dispatch `taskId` and the claimed task is the tell.

Still true after the fix: a worker session reused across tasks keeps its first task in the ledger, so `resumeWorkerSessionForActiveClaim` checks the wrong task for it. The fix stops the path that led there; the ledger's one-row-per-session shape is unchanged.

## Current retrieval

- [flowdown compiler runtime model](../../../concepts/decisions/flowdown-compiler-runtime-model.md)
- an internal note
