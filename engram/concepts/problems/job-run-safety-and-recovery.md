---
created: 2026-05-24
updated: 2026-08-21
---
# Job Run Safety And Recovery

Long-running jobs need explicit safety brakes and recovery paths because liveness, session ownership, and completion state drift independently.

## Rules

- Scheduled tasks, coordinators and workers must remain active until shell work finishes. The interactive exec completion callback is hard-disabled for cron and subagent session keys because it would let the orchestration lifecycle end before the command. If `exec` yields, the run uses bounded `process` polling and then reports through its normal task or job completion path. Flowdown follows the same rule because its runtime owns waits, resume dispatch and terminal state. See an internal note and an internal note.
- Resume caps are platform-level safety brakes. A cap of 0 is meaningful and must not be treated as absent.
- Dirty completion is invalid: jobs with failed or unresolved work should park for review instead of auto-completing.
- Attention parking needs a clear control path. `job_status` should expose the exact attention flags and recommended clear action; `job_resume` should clear `needsOperatorAt` / `needsOperatorReason` / `bailedOutAt` only when the operator has reviewed the state and wants the coordinator to continue.
- A live long-running worker must not be reaped only because it is quiet. Liveness checks need session/run ownership evidence.
- `task_complete` and related lifecycle calls should verify that the completing session owns the task.
- Zombie active-run recovery differs from normal input requests; detect missing active run state and recover through orchestrator-aware paths.
- Background process failures need an escalation chain from worker to coordinator to the calling thread.
- Slash commands must be persisted as transcript turns before dispatch, or compaction/restart paths can make them vanish.
- Worker liveness must come from the durable worker ledger, not session-file
  inference or transient subagent events.
- `job_close` is completion-only and should refuse active workers. Use
  `job_cancel` / `worker_cancel` for cooperative stop intent, and preserve
  sessions rather than deleting them.
- Operator-attention flags are owned by the orchestrator and explicit operator
  close/resume actions. Completion tools must not clear them merely because a
  task or run finished; instead avoid setting spurious attention flags when all
  tasks are already terminal and the run is only finalising.
- Single-task mutations must be atomic row updates, not `list-all -> mutate one
  -> save-all`. Full-array task saves can revert sibling claims under parallel
  workers. Claims should be conditional SQL updates, and task status/link/fail/
  complete/retry mutations should update only their row.
- Denormalised parent child-id arrays can drift under stale full-row saves.
  Display run lists from the child `runs` table and append orphaned rows rather
  than trusting `job.runs` as authority. Run membership on an existing job is
  owned only by the narrow `appendJobRunId` / `deleteRun` operations;
  `persistJobRecord` writes `runs` on insert but preserves the stored value on
  conflict, so a full save from an older Job snapshot can never erase a run
  appended in the meantime. See the run-membership ownership section below.
- A finished job/run can be reopened for follow-up by targeting the intended
  run, reactivating it, clearing job attention state, and resetting the resume
  budget. Agent paths use explicit `resumeRunId`; coordinator-owned follow-ups
  add tasks to their own run.
- Late worker completion after a job is closed can create a real deliverable
  after the coordinator has already reported none. Job close/cancel flows should
  either wait briefly for near-complete workers or surface post-close
  completions instead of orphaning the result.

## Related

- [[coordinator-completion-resume]]
- [[coordinator-task-health]]
- an internal note

## History

- 2026-06-25: Added operator-attention ownership, task-store atomic mutation,
  run-list drift, same-run follow-up, and late-completion reconciliation rules.
- 2026-08-10: Recorded the authoritative run-membership fix for GitHub #204
  (`persistJobRecord` insert-only `runs`, `orderJobRuns` read-time repair).

## Current start, input and completion ordering

The default `job_create` is atomic from the caller's perspective. It persists the Job and Run, constructs the complete coordinator brief and starts the coordinator through the subagent runtime before returning `accepted`. Start failure marks the Run failed and returns a tool error. `autoRun: false` is the explicit creation-only path. Model-visible claims of unattended continuation are permitted only when the current turn has an accepted `job_create` or teammate background start.

Answered operator input outranks terminal-looking planning state. `job_request_input`, `job_provide_input` and terminal reconciliation share the per-job mutex. A resume request remains armed after the coordinator is queued and retires only when durable progress appears after `needsResumeSince`; the cooldown prevents duplicate dispatch and the retry cap parks repeated failures. A completed job may never derive `needs_input`, but automatic completion must not clear genuine `pendingReview` or an answered request still awaiting resumed progress. Manual close may clear them because it is an explicit operator decision.

Job cancellation delivers an idempotent typed `job-cancelled` callback to `createdBySession`, with durable reason and notification state for restart retry. Completion and cancellation therefore both wake the originating thread through the central session-input service.

## Project and Workspace boundary

A job belongs to exactly one Project. Coordinator and worker rosters derive from that Project's effective membership, and claim/spawn admission rejects a globally registered but out-of-Project worker. The runtime persists team-member registration atomically so a parallel spawn cannot lose an earlier member.

A job session cannot switch away from its persisted job Project; an already displaced session may return. Before creating directories, rows or a coordinator, `job_create` proves `manage` access for the coordinator and every declared worker against every local Workspace. Authoring flows use the current Project's exact default Workspace, never the first listed agent-private Workspace. Full incidents, mutex details and acceptance evidence are in an internal note.

## Authoritative run membership (GitHub #204)

`job_status` could omit a completed follow-up run after stale-run recovery. GitHub #204 was originally closed against adjacent completion-delivery work (introduced by `5edd1e6ce`, with a partial UI reconciliation in `19b844040`), but a 2026-08-09 current-code and Git-history review confirmed the exact defect still lived in v0.3.135 and HEAD. The `runs` table always kept the full row, so this was never run data loss; the denormalised `jobs.runs` JSON array dropped the run ID and hid intact work from model-facing status.

The failure was deterministic when adding a new run to a completed job. `job_run`, `run_create` and the fallback-run path in `task_add` read a completed `Job`, inserted the new run, appended its ID atomically, then called `reactivateJobIfNeeded` with the older snapshot. `saveJob` delegated to `persistJobRecord`, whose conflict update rewrote `runs = excluded.runs` and immediately removed the appended ID. Any other stale full-job save could cause the same lost update.

The fix sets one ownership rule (verified in `runtime/src/jobs/store/`):

- `persistJobRecord` writes `runs` only on insert and preserves the existing value on conflict, so a full save from an older snapshot cannot erase a run appended in the meantime.
- Existing-job membership changes belong only to `appendJobRunId` and `deleteRun`.
- The auto-run path in `job_create` now calls `appendJobRunId` explicitly (`runtime/src/agents/tools/jobs/job-create.ts`) instead of mutating `job.runs` and persisting the full job.

Legacy drift is repaired at read time by the pure `orderJobRuns` helper (`runtime/src/jobs/model/run-order.ts`). It treats `listRuns` rows as authoritative membership, retains valid IDs from `job.runs` in their recorded order, and appends untracked rows by creation time. Both the job RPC surfaces (`runtime/src/jobs/rpc-job.ts`) and `job_status` (`runtime/src/agents/tools/jobs/job-status.ts`) use it. RPC display status still derives from task progress; `job_status` preserves stored run lifecycle and adds `taskProgressStatus`, keeping the v0.3.119 contract.

Regression evidence was captured before the source fix: the focused unit run failed exactly two new cases (reactivation removed the newly appended ID; `job_status` returned only the tracked run instead of the authoritative follow-up). After the fix `job-runs.test.ts`, `reactivate-job.test.ts`, `job-attention-status.test.ts` and `job-project-default-workspace.test.ts` passed 29/29, and the plugin TypeScript check passed via `runtime/node_modules/.bin/tsgo -p plugin/tsconfig.json`. See an internal note.

## Cancellation, plan closure and output truth (2026-08-16–18)

Cancellation is a resumable pause, not deletion. Revival is centralized in `job-revive.ts`: revive the newest cancelled run, preserve older work as pending, reset approvals and stale running-ledger fields, prefer an existing worker session, and never revive done, failed, dropped or pending-review work implicitly. If no real run exists, park the structural absence; a recovery path must never fabricate a run identity.

Terminal tasks do not prove a plan is complete. Final status, `run_complete` and job closure share one transition-time check against `plan.md` checkboxes, with explicit continue, tick, drop-with-reason and override exits; absent or unreadable plans fail open and mid-pipeline transitions remain exempt.

An active run with no tasks has its own sustained watchdog, gated by transcript freshness, provider-capacity holds and pending review. It fires **15 minutes after the run was created, or sooner once the coordinator's transcript is stale past the liveness threshold** (#568) — the grace exists because planning looks exactly like a stall from outside, and does not need serving once the coordinator is known to have stopped. A transcript older than its own run is not evidence: the coordinator session key carries the run id, so it cannot predate it. When it fires it now says so on the job's own record, once per run, because the reason otherwise reaches only the coordinator as a resume prompt. It still cannot tell a coordinator stalled inside a provider retry from a dead one — transcript mtime is the only liveness signal it has. `task_complete` still blocks Workspace links whose outputs are absent, but `deletedOutputs` lets a worker explicitly and durably acknowledge files it created and deliberately removed; transient domain events are not a deletion ledger.

Provider exhaustion parks a job until the soonest usable cooldown before retry budgets mutate. Status alone is not artifact evidence: inspect the job Workspace, remember that its directory uses the job slug, and treat `description` as the required `job_create` brief field. Chronology: an internal note and an internal note.
