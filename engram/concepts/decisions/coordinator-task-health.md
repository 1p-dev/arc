---
created: 2026-05-05
updated: 2026-05-20
---
# Coordinator Task Health

Coordinators must recover before retrying, audit the whole task board on wake, and hard-stop confirmed loops instead of launching another same-shape worker.

## Recover Before Retry

Abrupt session ends are not failures by themselves. Before retrying a claimed task, the coordinator must inspect `job_status`, identify whether the prior end was abrupt, digest the prior worker session, check the workspace for produced artifacts, and decide whether to resume, retry fresh, or decompose.

Never spawn a third worker on the same run until the coordinator can name why the previous worker stopped. "It went silent" is a reason to investigate.

## Board Health

`job_status(jobId)` is the canonical whole-board audit. Check for stale claims, orphaned pending or approved tasks, dead-weight tasks, and loops. If the audit changes plan state, update `plan.md` in the same turn.

Superseded or no-longer-needed tasks should be dropped, not failed. `task_drop` marks a task as intentionally removed from the plan, while `task_fail` means work was attempted and could not be completed.

## Loop Detection

A loop means the same task shape, same approach, or same failure has repeated more than twice. Confirm with at least two sources: job history, session digests, workspace artifact diffs, or plan history.

Once confirmed, stop dispatching, fail the in-flight task with a loop-detected reason, and use `operator_ask` with evidence and concrete options. Do not auto-recover from a confirmed loop.

## Drop Vs Fail

`task_drop(taskId, jobId, reason)` sets `status = "dropped"` and appends a `dropped` activity. Dropped tasks are terminal for job completion, but they do not satisfy dependencies. The coordinator must explicitly drop or rewire dependent tasks.

`task_fail` remains for real attempted failures: infrastructure issues, impossible inputs, capability gaps, or stale worker claims.

Tool visibility must match skill prose. If a coordinator skill mentions `task_drop`, the coordinator's force-loaded tool set, prompt obligations, and bottom tool list must also include it; otherwise the model will describe dropping and call the nearest visible tool.

## History

- 2026-05-05: `job-coordinator`, `flowdown-compile-coordinator`, and `flowdown-compile` were updated with recovery, health-audit, and loop-detection gates.
- 2026-05-20: Added `task_drop` as the distinct verb for intentional cleanup and documented visibility requirements.
