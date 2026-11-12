# Jobs and orchestration

This page explains how [Jobs](https://docs.1p.dev/parts/jobs/) works.

A job is the unit of coordinated multi-agent work: a brief, a team, a living plan, phases that run in order, and a durable record of what happened. It exists for work that outlives a single chat turn, needs more than one agent, or has to stop and ask a person partway through.

## Vocabulary

A job has **phases**, which run in order, and **tasks**, which run in parallel inside a phase. In code the phase record is called a run: the table is `runs`, the field is `runId`, the tools are `job_run` and `run_complete`. Elsewhere in Player One a run is one execution of a flow or a scheduled task, so read `runId` on a job as "which phase".

## The records

| Record | Holds | Table |
|---|---|---|
| `Job` | `title`, `description` (the coordinator's brief), `status`, `workspaces[]`, `team`, `orchestrator`, `runs[]` | `jobs` |
| `Run` (a phase) | `instruction`, `status`, `tasks[]`, `dependsOn[]`, `order`, `coordinatorSessionKey` | `runs` |
| `Task` | `title`, `description`, `status`, `assignedTo`, `assignment`, `dependsOn[]`, `sessionKey`, `artifacts[]` | `tasks` |
| `TaskActivity` | the audit trail, one row per state change | `activities` |
| `MailboxMessage` | team traffic and operator alerts, with `inputNeeded` | `messages` |
| `WorkerRun` | the restart-safe worker ledger | `job_worker_runs` |

Types are in `runtime/src/orchestration/types.ts`, the store in `runtime/src/jobs/store/`. All of it is one SQLite database at `<state dir>/jobs/orchestration.db`, resolved by `resolveOrchestrationDbPath` through `playerOneStatePath`, never from the home directory: on a hosted installation the state directory is not under `$HOME`.

Stored status values, exactly as written:

- Job: `active`, `completed`, `cancelled`, `archived`.
- Run: `planned`, `pending`, `active`, `done`, `failed`, `cancelled`.
- Task: `pending`, `planning`, `approved`, `claimed`, `done`, `failed`, `dropped`, `cancelled`.
- Worker run: `spawning`, `running`, `done`, `failed`, `cancelled`, `retired`, `stale_unknown`.

A job belongs to exactly one project, and the coordinator and worker rosters derive from that project's membership. It carries `createdBySession` (provenance, written once) and `operatorSession`, the chat that last acted on it and therefore the one it now writes back to.

## One job, start to finish

1. A trusted caller calls `job_create` with a `title` and the whole brief in `description`. The tool persists the job and its first phase, resolves the workspace and starts the coordinator before returning; a failed start marks the phase failed and returns a tool error.
2. The coordinator plans. Its session key is `agent:<coordinatorId>:subagent:job-<jobId>-<runId>`, from `makeCoordinationSessionKey`, so a session always names the phase it belongs to.
3. It writes the plan to `plan.md` in the job's own directory, `<workspace>/jobs/<year>/<Mon>/<slug>`, and keeps it current.
4. For each task it calls `task_spawn_worker`, which claims the task and spawns the worker session in one call. The claim checks the assignment first (`runtime/src/jobs/model/task-assignment.ts`, #641): when the job names agents for its work (the members `job_create` was given, or roster agent ids in the brief or the task), a task given to any other agent is refused without an `assignmentReason`; when the generic worker gets coding or research work while a specialist declaring that domain is on the roster, the claim goes ahead and is flagged. Either note is stored on the task as `assignment` and shown on the operator's task view and in `job_status`.
5. The worker loads the `job-worker` contract skill, calls `task_link_session` to take the claim over, works, and closes with `task_complete` or `task_fail`.
6. That call wakes the coordinator through `wakeCoordinatorForTaskEvent`, which delivers an `[[oc:task-event]]` turn into its session.
7. The coordinator verifies, calls `run_complete`, then opens the next phase or finishes.
8. Once every phase is terminal and clean, the orchestrator sweep flips the job to `completed` and delivers a completion turn to the chat the job answers to.

## The coordinator and the plan document

The coordinator plans, dispatches and checks; it never does task work itself. The task lifecycle is coordinator-owned (claim, spawn, link, then complete or fail), so the activity trail is always populated and sessions are always linked.

The plan is a Markdown file rather than a database column, and its checkboxes are load bearing. `runtime/src/jobs/model/plan-progress.ts` parses them at transition time, so a phase whose board is empty cannot read as "objective met" while the plan still has unchecked stages. Anything but an empty box counts as resolved, and a job with no plan file has nothing outstanding: falsely blocking a finished job is the worse failure.

After its first turn the coordinator gets a short job status appended to each turn's context instead of the full brief (`runtime/src/agents/prompt/job-context.ts`): `[Job "<title>" status: <n> pending, <n> in progress, <n> done, <n> failed | Job ID: <id>]`, followed by a phases line once the job has more than one phase or a plan. Since 0.3.275 the task counts add cancelled and dropped tasks, and the phases line failed and cancelled phases, each only when it is not zero: a cancelled job's coordinator used to read "0 pending, 0 in progress, 0 done, 0 failed", and every other job's line stays byte for byte what it was.

## Workers, and why the coordinator stops

The coordinator ends its turn after dispatching rather than waiting. That is what makes parallel tasks possible, and why the wake path above exists.

It also creates a trap the runtime handles explicitly. The subagent machinery reads every run end as "subagent task completed", so a coordinator yielding the moment a worker went active used to post a false "Task completed" bubble into the operator's chat. `runtime/src/agents/announce-suppression/worker-inflight.ts` tracks in-flight workers per coordinator session and suppresses that announce until all clear. It is in-memory on purpose, so it fails open: the worst case after a restart is the old behaviour, never a wedged completion.

Worker liveness comes from the ledger, not from inference. The spawn and the ending are both recorded, and that ledger is what cancel, recovery and the stuck-claim classifier read.

## Gated phases

Plan approval is per job, set as `team.config.planApproval` at creation. With it on, `task_claim` refuses a pending task and routes the caller to `task_submit_plan`, which puts the task into `planning`.

The operator approves or rejects on the job page, which calls `job.approvePlan` or `job.rejectPlan`. Approve moves the task to `approved` and stamps `planApprovedBy`. Reject returns it to `pending`, clears the plan and the assignee, and sends the reason back to the submitting agent. Both write an activity row. `runtime/src/jobs/model/plan-routing.ts` owns the refusals and each names the next tool in a machine-readable `nextAction`, because a refusal that says only "wrong status" has stalled a real job.

`requirePlanning` is a separate switch: it tells the coordinator to consult the operator before creating any tasks.

## Needs input against needs attention

Two different states with different owners, and the difference runs all the way to the badge.

**Needs input** is `orchestrator.pendingReview`. The coordinator hit a decision only a person can make and called `job_request_input`, which records a durable summary and questions, delivers a `[[e:job-needs-input]]` card to the chat the job answers to, and ends the turn. While it is set the health check skips the job: no auto-complete, no reap, no resume. `job_provide_input` records the answer, clears the flag and arms a resume carrying the decision. `job.resume` refuses this state, because resuming would drop the answer path.

**Needs attention** is `bailedOutAt` or `needsOperatorAt`: the orchestrator exhausted the resume budget, or the job went terminal with failed work. A dirty job never flips to `completed` on its own. Both flags survive a restart and clear only on an explicit operator action.

Both outrank the stored status when display state is derived, in `ui/src/lib/jobState.ts` and its server mirror `jobInView` in `runtime/src/jobs/store/job-views.ts`. A coordinator that asked a question then closed its phase leaves `pendingReview` on a `completed` row, and the question has to stay answerable.

## The board

Tasks render in three columns: Pending, In Progress (`planning`, `approved`, `claimed`) and Finished. Finished holds every task that stopped moving, which is not the same as every task that succeeded, so each card carries an outcome badge: Done, Failed, Dropped or Cancelled. Dropped means the coordinator decided the task was no longer needed, and does not count as a failure.

## Cancel, resume and close

Cancellation is a resumable pause. `cancelJob` in `runtime/src/jobs/lifecycle/cancel.ts` writes the durable state as one block (phases, tasks, the job row, the worker ledger) before any delivery, then interrupts each worker and the coordinator with a `job-cancelled-stop` message. It deletes no phase, task, session, transcript or workspace. It returns before anyone has stopped, and says so with `cancellation: "requested"`.

`rearmJobForResume` in `runtime/src/jobs/lifecycle/resume.ts` is the other half. It revives cancelled work through `job-revive.ts` (newest cancelled phase first, older work kept pending, an existing worker session preferred over a fresh spawn), clears the attention flags, resets the resume budget for a caller that is not the job itself, and dispatches through the same `resumeJob` funnel the timer uses, so the cap, the load governor and the provider-capacity hold still apply.

Both functions are shared by the `job_cancel` and `job_resume` tools and the `job.cancel` and `job.resume` RPCs. The rules about what cancelling writes and what resume refuses do not survive being written twice.

### Cancelling one worker

`worker_cancel` is the brake, not a request (operator ruling, 2026-11-11): it stops one worker at once, where `job_cancel` asks. Asking a worker to wind down in its own time is a message to it. The tool (`createWorkerCancelTool` in `runtime/src/agents/tools/jobs/workers.ts`, its effects in `worker-cancel-stop.ts`) works in four steps, in this order:

1. The worker's ledger row is marked `cancelled` first, so the end of the run it is about to cut is read as a cancelled worker's: `task_complete`, `task_fail`, `task_drop`, `task_log` and `task_link_session` refuse it with `worker_cancelled`, and neither the silent-exit reminder nor the restart nudge speaks to it.
2. The stop is the one `oc_subagents` `kill` makes, through `stopSessionByKey` in `runtime/src/agents/subagent-control.ts`: the worker's turn is cut (the model call and any tool call in progress end), the sessions it started below stop, and the halt removes its timers, drops its queued inputs, ends its background commands and marks its session row halted. The authority is the ledger, not the session tree, since the resource guard cancels workers it did not spawn. The session, its transcript and its workspace are kept, and the task stays claimed for the coordinator to reassign. A coding-harness session's turn is not cut from here.
3. The worker is told why by a typed `worker-cancelled` entry (runtime-written only, memory policy `omit`) through `recordPassiveSystemEntry`, which starts no turn and answers only once the write has succeeded. After an abort the entry is written behind the stopped run; when the stop could not be made it joins the turn still running. The cancel waits at most 5 seconds for it.
4. The result says what happened: `controlMode: "hard_abort"`, `termination` (`aborted`, `not_running`, or `failed`, the one a caller must not read as stopped), `workerNotice` (`recorded`, `joined_running_turn`, `queued` or `not_recorded` with `workerNoticeError`), and `stoppedBelow`, `wakesRemoved`, `commandsEnded` and their siblings when the halt did something.

A worker cannot cancel itself (`invalid_request`): the stop would cut the turn making the call.

**Resuming a cancelled worker.** A job resume is the only thing that un-cancels a worker. It revives the worker's ledger row, lifts the halt of each worker it revives (`liftSessionHalt` with `{ jobResume: true }`), and, before the coordinator is dispatched, writes each one a `worker-resumed` entry (`tellRevivedWorker` in `runtime/src/jobs/lifecycle/worker-resume-notice.ts`, the same passive path). Without it a revived worker's transcript still ends on its stop entries, which outrank a teammate's "carry on", and a worker on the dev host rightly refused its coordinator. The entry names who resumed the job (the calling chat's session key, or the operator for the job page's Resume), the reason as one line of at most 300 characters, says it ends every earlier notice to stop, and says either that the task tools take the worker's calls again for the tasks it still holds or, holding none, to wait for the coordinator. The resume reports the workers it could not tell as `revived.workersNotTold` (a worker that never ran has no transcript), and the coordinator's resume note names them. The coordinator's message is still what starts a revived worker again.

A manager's own message to a halted worker lifts the halt but does not revive a cancelled ledger row, so the task tools still refuse it. The operator's message in the worker's chat lifts the halt and writes no entry.

**No reminder contradicts a stop.** The silent-exit reminder (`runtime/src/gateway/player-one-registrations/silent-exit-reminder.ts`) tells a worker whose run ended with a claimed task to close it. It stays silent when a stop stands behind the run end (`stopBehindRunEnd`), read from three witnesses because no one of them sees every stop: a standing stop (`standingWorkerStop` in `jobs/lifecycle/worker-stop-state.ts`: the ledger row is cancelled or the session is halted), the hook's own outcome (`killed`, `reset` or `deleted`), and a stop the gateway recorded for that same run id (`peekRecentSessionAbort`), which covers the operator's Stop and a manager's stop whose halt has not reached the session row yet.

`job.close` is completion only: planned and pending phases go done, active ones failed, the job `completed`, the attention flags cleared.

## Recovery

`createOrchestrationService` in `runtime/src/jobs/orchestrator/service.ts` registers one loop. On start, `startupRecovery` scans active jobs for in-flight tasks: a `claimed` task with a worker session key gets a resume nudge queued against that session so the worker keeps its context, and the rest reset to pending with a coordinator resume armed. The nudge reads the worker's stop state when it is sent (`sendTaskResumeNudges` in `runtime/src/jobs/orchestrator/task-resume-nudge.ts`) and skips a worker that is cancelled or halted, logging `task-resume-nudge-skipped`; a stop state it cannot read skips that worker only. A timer then runs `checkJob` over every active job.

The thresholds live in `runtime/src/jobs/orchestrator/timings.ts`.

| Constant | Value | Guards |
|---|---|---|
| `POLL_INTERVAL_MS` | 30s | the sweep cadence |
| `CLAIMED_TIMEOUT_MS` | 15 min | a task stuck in `claimed` |
| `PLANNING_TIMEOUT_MS` | 15 min | a task stuck in `planning` |
| `WORKER_LIVENESS_MS` | 5 min | transcript freshness that vetoes a reap |
| `STALE_RUN_GRACE_MS` | 90s | an active phase whose tasks are all terminal |
| `TASKLESS_RUN_GRACE_MS` | 15 min | an active phase that never grew a task |
| `RESUME_COOLDOWN_MS` | 90s | duplicate resume dispatch |
| `MAX_RESUME_ATTEMPTS` | 3 | the resume budget, overridable per job by `maxResumeAttempts` (set at creation through `job_create`'s `config.maxResumeAttempts`, an integer 0 to 10), where 0 means never |

Two limits, plainly. Transcript modification time is the only liveness signal available, so the watchdog cannot tell a coordinator stalled inside a provider retry from a dead one. And when every configured account is rate limited, resume is held and `waitingOnProviderUntil` is written, so a waiting job does not read as a stalled one.

## Inspecting how a job ran

`job-debugger` is the platform skill for tracing a job across its coordinator and workers, with the `job-debug` toolset (`debug_job_trace`, `debug_session_list`, `debug_session_read`). One agent force-loads it: the built-in Debugger, which is not a core agent and is made only when the operator runs the hidden `/trace` command (`ensureDebuggerAgent` in `runtime/src/agents/registry/provision.ts`). Nothing else adds it (operator, 2026-11-11). The words on a forged agent's card no longer make it a debugger, the coordinator's default hint went, and the boot's fill of `agent_profiles` removed it once from the agents an earlier build had given it that way (`wasGuessedDebuggerFromWords` in `runtime/src/agents/agent-profiles/fill.ts`). A force-load or hint an operator adds by hand stays. Testing jobs loads it by hand and takes it off in the same round, since a result read with it on is not a result about the product (`dev-skills/testing-live/SKILL.md`).

## The RPC surface

`runtime/src/jobs/rpc-job.ts` registers the `job.*` methods the UI uses, plus `agent.tasks`.

| Group | Methods |
|---|---|
| Lifecycle | `job.list`, `job.get`, `job.stats`, `job.close`, `job.cancel`, `job.resume`, `job.delete`, `job.clear` |
| Phases and tasks | `job.runs`, `job.run`, `job.runStart`, `job.runDelete`, `job.taskAdd`, `job.tasks`, `job.taskDetail`, `job.retryTask` |
| Gates | `job.approvePlan`, `job.rejectPlan` |
| Reading | `job.activities`, `job.messages`, `job.sessions`, `job.usage` |
| Workspace | `job.workspaces.update`, `job.workspace.list`, `job.workspace.search`, `job.workspace.download`, `job.workspace.upload` |
| Operator | `job.operatorInbox`, `job.operatorMarkRead`, `job.healthCheck` |

`job.list` takes `summary: true` and returns a `JobSummary`, dropping `description` and `plan` so a long list carries no multi-kilobyte free text. View classification, tab counts and paging happen in SQL in `listJobsView`.

Jobs are at Dashboard > Jobs (`/jobs`), one job at `/jobs/<jobId>`, its tabs as path segments: `/jobs/<jobId>/tasks`, `/plan`, `/files`, `/messages`, `/activity`, with `team` the default. The Plan tab downloads `plan.md` from the workspace rather than reading a column.

## Related

- [Workspaces and cloud sync](workspaces.md)
- [Agents and Forge](agents.md)
- [Projects](projects.md)
- [Sessions and chat history](../runtime/sessions.md)
- [Resource awareness](resources.md)
- [Flowdown overview](../flowdown/README.md)
- [Runtime RPC methods](../reference/rpc-methods.md)
- Customer page: [Jobs](https://docs.1p.dev/parts/jobs/)
