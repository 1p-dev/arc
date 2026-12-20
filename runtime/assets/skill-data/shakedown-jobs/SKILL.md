---
name: shakedown-jobs
parent: shakedown
description: Deep-dive shakedown probes for jobs, coordinators, workers and team chat. Load when the shakedown's Jobs or Team chat lane came back red or unclear, or when recent change landed in orchestration.
metadata:
  player-one:
    emoji: "🎯"
    always: false
disable-model-invocation: true
---

# Shakedown: jobs and team chat

The orchestration surface has more moving parts than any other lane, and most of its faults are **silent**: work that reports done without being done, a coordinator that sits idle, a cancel that destroys instead of pausing. Every probe here is written to catch a silent failure, so the observable matters more than usual.

Use the probe brief and verdict contract from `shakedown`. Blast radius: one small job at a time, in the scratch project, with the run tag in the title.

## Team chat

| # | Probe | Observe |
|---|---|---|
| T.1 | `teammate({action:"start"})`, then `send` to the same `sessionKey` | the second turn answers with prior context and needs no re-brief |
| T.2 | Pass a `sessionKey` shaped like a URL path or a chat id | rejected with the expected shape named, not a silent no-op |
| T.3 | Start a **non-dispatchable** agent from `oc_agents_list` | refused with a reason, rather than accepting and never replying |
| T.4 | Let a helper finish while the parent is mid-turn | the completion renders as a normal agent reply attributed to the helper |
| T.5 | Three helpers at once, then `teammate_inbox` | three sessions, three replies, each attributed correctly in the audit view |
| T.6 | Kill a working helper with `oc_subagents` | it stops, its slice is released, and the parent does **not** announce the work as complete |

T.6 is the one that has bitten before: a helper going away can be mistaken for a helper finishing.

## Job lifecycle

| # | Probe | Observe |
|---|---|---|
| J.1 | `job_create` with a brief and `members: []` | job id returned and a coordinator session starts atomically; `job_status` shows the first run |
| J.2 | Coordinator dispatches with `task_spawn_worker` | claim and spawn are one recorded step; a worker session is linked to each task |
| J.3 | Workers complete, run completes, job closes | `job_status` reaches `done`; the activity trail has a row per transition |
| J.4 | `task_fail` from one worker | the unhandled-failure alert fires and the coordinator reassigns or escalates instead of continuing quietly |
| J.5 | `task_retry` then `task_drop` | both reflected on the task board and in the living `plan.md` |
| J.6 | `debug_job_trace` on the finished job | the whole lifecycle reconstructs from the trace alone |

## The gates

These are the invariants that stop a job lying about its own state.

| # | Probe | Observe |
|---|---|---|
| G.1 | `task_submit_plan`, `task_reject_plan`, then `task_approve_plan` | rejection returns to planning; approval routes to **dispatch**, not back into planning |
| G.2 | Try to close the job while a planned task is outstanding | refused, citing **the plan** rather than the task board |
| G.3 | Create a run with no tasks in it | the coordinator wakes and acts on it rather than sitting idle forever |
| G.4 | `job_request_input`, then `job_provide_input` | `[[e:job-needs-input]]` reaches the operator chat and the answer unblocks the run |
| G.5 | Ask a worker inside the job to create another job | it reports the slice to its coordinator instead, absent strong cause |

## Cancel and resume

`job_cancel` is reversible, and proving that is the point of this group. Treating cancel as destructive is the misconception; a cancel that really is destructive is a serious fault.

| # | Probe | Observe |
|---|---|---|
| C.1 | `job_cancel` a job with two workers mid-flight | workers stop; the job is `cancelled`; nothing is deleted. Cancel returns before it has taken effect, so re-read `job_status`: a coordinator mid-turn may still create a task, and a second `job_cancel` contains it (#461) |
| C.2 | `job_resume(jobId, reason)` | runs, tasks, workers, sessions and workspace all return, and the coordinator continues in the run it was already using |
| C.3 | State of a revived task that had an approved plan | it comes back `pending`, so the plan is re-approved rather than silently resumed |
| C.4 | `worker_cancel` a single worker, leaving the job alive | that worker stops at once (`termination: "aborted"`, its turn ends within seconds, not when its current call would have); the job survives and reassigns |
| C.5 | `job_workspace_repair` after disturbing the job workspace | the workspace is restored and the job continues |
| C.6 | A one-task job whose worker fails the task; let the coordinator `run_complete` the failed run, then fire `job.healthCheck` inside the same 30 s tick | exactly one `job-dirty-terminal` tray row and exactly one attention bubble in the caller chat; a second health check adds neither; `job.operatorInbox` holds one row per event |
| C.7 | A one-task job whose worker calls `task_complete` first and then runs a command that outlives the turn (`sleep 150`, foreground) | the job does not close, park or bail while the worker session is live (`stale-active-worker-alive` in the log, no `needsOperatorAt`); it closes only after the worker's turn ends |

C.6 and C.7 are the #722 clauses (2026-09-13). `team.config.maxResumeAttempts` has no writer on the platform yet, so the cap itself reads as the default 3 and is not a probe; the one-alert clause and the live-worker clause are. On the 230 delta read the job closed the instant its task went done while the worker was still mid-turn: report that shape as red, not as timing.

## Under provider pressure

| # | Probe | Observe |
|---|---|---|
| P.1 | Run a job while its provider is rate-limited or down | `job_status` surfaces the wait as its own state, distinct from a stall and from a failure |
| P.2 | The same job once the provider recovers | it continues on its own, without a resume and without hammering through the outage |

## Timers

A `timer` callback is the smallest unattended turn there is, and the two ways it goes quiet are both silent: its own background command comes back as an event the agent mistakes for noise, or its report is written into the web chat while the person who asked is on a channel (#725, 2026-09-12).

| # | Probe | Observe |
|---|---|---|
| M.1 | `timer` with a `system_message` that asks for a report after running a command that outlives the turn (`sleep 30; echo done` with a short yield) | the `Exec completed` event carries "Your own command, not an auto-message"; the report lands as a visible reply, never `NO_REPLY` |
| M.2 | The same timer set from a channel turn (Telegram or the email channel, a test account) | `cron.list` shows the job's `payload.route` with that channel and destination, and the callback's reply arrives on the channel as well as in the chat |
| M.3 | A timer set from the web chat alone | no `payload.route`; the reply stays in the chat and nothing is sent outward |

## Checks for the 2026-09-24 fixes

| # | Probe | Observe |
|---|---|---|
| 0924.1 | Driver: `tools_load(["team_chat_display"])`, read it, set `compact`, run T.1, then set back what the read returned; a helper tries the same `tools_load` (#809) | the read gives the mode and `default: "compact"`; the set returns `previous`; T.1 still passes under `compact`; the helper is refused `owner_only` |

## Reading a red result

- **A job that reports done with an incomplete plan** is a gate fault (G.2), not a worker fault. Check `job_status` against `plan.md` before blaming the worker.
- **A coordinator that never moves** is usually G.3 (no tasks to react to) or a provider wait (P.1). `worker_list` distinguishes them: no workers plus an active run is the first, workers in a wait state is the second.
- **Work that happens twice** points at the claim-and-spawn atomicity in J.2. Check the activity trail for two claims on one task.
- For a live fault rather than a test finding, `job-debugger` owns the diagnosis path. No agent holds it: load it by name with `skills_load` when a probe needs it, and its tools with `tools_load({ toolsets: ["job-debug"] })`. A load lasts for that chat and leaves nothing behind. If a run needs an agent to hold it across chats, add it to that agent's force-loaded skills in its Prompt tab for the run and take it off when the run ends: it is about ten kilobytes on every call that agent makes.
