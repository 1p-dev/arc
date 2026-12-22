---
created: 2026-05-16
updated: 2026-08-21
---
# Coordinator Completion And Resume

Coordinator completion and resume behaviour fails when it depends on the UI to notice and drive server-side workflow state.

## Known Gaps

- Coordinators can end a turn without calling `run_complete` or `job_close` unless those tools are visible and the prompt makes closure mandatory.
- `operator_notify` with an in-app channel is not a reliable user-visible notification unless the UI actually surfaces it.
- Empty run summaries produce poor completion injections. Completion messages need real summary content or should be omitted.
- `chat.inject` writes to one session. It is not a general notification mechanism.
- Auto-bump turns must not trigger parent-facing subagent announcements. Synthetic maintenance traffic needs a separate signal path so the UI can distinguish real child output from automatic continuation noise.

## Resume Rules

- Coordinator auto-resume must execute server-side. A browser tab cannot be the only worker responsible for advancing orchestration.
- Restart should preserve worker session context when resuming, rather than creating a new disjoint worker session for the same task. Since 2026-07-22 this is an explicit ordered preference rather than a preference stated in prose, see below.
- Keep the resume safety ladder and attempt cap conservative. Raising retry counts without understanding the failure loop hides broken jobs.
- Task lifecycle tools should directly wake the coordinator on `task_complete`, `task_fail`, and `task_drop`. Polling or waiting for unrelated chat traffic adds avoidable latency.
- Claiming a task and spawning its worker must be atomic. Race-prone lifecycle seams belong server-side, not in skill prose.
- Use a peek-vs-consume distinction for continuation markers. Consuming before delivery can lose work; delivering before clearing can duplicate work.

## Restart Recovery Prefers Worker Session Reuse

On 2026-07-22 a coordinator woke after a gateway restart, saw a task reset to `pending` with a resume reason that said it needed reassignment, read `job_status`, and spawned a replacement before it ever read the durable worker ledger. The earlier worker had indeed ended in the restart drain, but the coordinator could not know that without checking. Full account: an internal note.

The gateway chat continuation path can wake an existing worker session after its previous run ended, so task state, worker-ledger state and reusable chat state recover independently. A status of `pending`, `failed`, `ended` or `stale_unknown` is not by itself proof that a fresh worker is needed. A terminal ledger row describes the previous run, not whether its session can be reused.

Recovery order is fixed: continue a live worker, wake or restart its existing session, and spawn a fresh worker only as a last resort.

1. Read `job_status(jobId)` and `worker_list({ jobId, runId, includeTerminal: true })` before `task_retry` or `task_spawn_worker`.
2. For each recovered task, locate its latest prior worker row. Treat that ledger row as primary state and use `worker_status` only for an ambiguous point refresh.
3. If the ledger shows recent life, leave the worker running. Steer it only when it needs a correction or a continuation instruction.
4. Otherwise use `teammate({ action: "send", sessionKey, message })` to resume that exact session. Durable session-input delivery safely reaches an active turn or starts an idle turn. Tell the worker to call `task_claim` first when the task is `pending` or `approved`.
5. Use `task_retry` only when the task state itself must be reset. A reset does not require a new worker; resume the previous session afterwards.
6. `task_spawn_worker` is the last step and needs a specific recorded reason: no suitable prior session, unsuitable agent or context, a deleted or forbidden session, or a failed resume call. A task status is not sufficient evidence.

`oc_session_status` is a usage and model-settings card, not a worker liveness check. `session_digest` reads the full transcript and is not a routine recovery or health tool. If ledger and workspace evidence are genuinely ambiguous and recent conversation would change the decision, read only a bounded tail with `oc_sessions_history({ sessionKey, limit: 6, includeTools: true })`. A full digest requires explicit operator confirmation.

## Where The Ladder Is Written

- `runtime/assets/jobs/coordinator-resume.md` opens with worker-ledger reconciliation and session reuse, and states that pending task state means recovery is required but does not prove that no usable worker session exists.
- `runtime/src/jobs/model/prompt.ts` (`buildJobResumePrompt`) tails the resume prompt with "Check `job_status` and `worker_list({ jobId, runId, includeTerminal: true })` before acting. Prefer resuming an existing worker session over spawning a replacement." When a previous coordinator key exists, the prompt now rebuilds state from the board, ledger and `plan.md` rather than automatically reading the full transcript.
- `plugin/skills/job-coordinator/SKILL.md` carries the six-step ladder under "Restart recovery (short version)" and the same preference under "Monitor and steer a running worker". The skill is force-loaded for the `coordinator` role through `ROLE_FORCE_DEFAULTS` in `runtime/src/agents/prompt-config/config.ts`.
- `runtime/src/agents/tools/jobs/task-spawn-worker.ts` repeats the guard in the tool description itself, so the rule survives even if the skill is not loaded.
- `runtime/src/agents/tools/jobs/workers.ts` implements `worker_list`, `worker_status` and `worker_cancel` over the durable ledger. `worker_list` reports `derivedState: "stale_suspect"` and `confidence: "uncertain"` for nominally active rows with no sign of life inside `WORKER_STALE_MS` (15 minutes), so the active count cannot be inflated by dead rows.
- `runtime/src/jobs/orchestrator/orchestrator.ts` `startupRecovery()` is the server-side half of the same preference. In-flight `claimed` tasks that still carry a `sessionKey` become `taskResumeNudges` entries and do not re-arm coordinator resume at all, because those workers report back themselves. Only the remainder go through `resetTask` plus a coordinator wake, and the wake reason is now `Gateway restart: N task(s) need coordinator recovery`.

Shipped as commit `9343c3a70` ("fix(orchestration): resume existing workers before respawn") and deployed to the bare-metal development gateway on 2026-07-22.

## Gotchas

- The resume call is `teammate({ action: "send", sessionKey, message })` across the whole coordinator surface. `runtime/assets/jobs/coordinator-resume.md`, the force-loaded `job-coordinator` skill and the `task_spawn_worker` description all issue it (from `runtime/src/agents/tools/teammate-tool.ts`); commit `9cf84f83d` ("Unify agent messaging through teammate", 2026-07-24) migrated the last holdout, the resume prompt, and `agent_chat` no longer appears anywhere under `plugin/`. `agent_chat` survives only as a compatibility wrapper whose description leads with a deprecation warning (`runtime/src/agents/tools/agent-chat-tool.ts:44-46`), and `teammate` accepts no `jobId` or `taskId`, only `action` (`start` or `send`), `agentId`, `sessionKey`, `message` and `replyTo`. See an internal note.
- The "re-assignment" wording was only replaced on the restart path. `resetTask` in `runtime/src/jobs/orchestrator/orchestrator.ts` still posts an auto-recovery message to the coordinator saying the task is "ready for re-assignment", so the phrasing that nudged the coordinator towards a fresh spawn is still reachable whenever a task is reset outside startup recovery.
- The recovery ladder and the reset ladder are different things. `resetTask` bumps `recoveryAttempts` and tells the coordinator to retry as-is, force decomposition, then escalate to the operator. Session reuse is orthogonal: the reset ladder decides the shape of the next attempt, the reuse ladder decides who performs it.

## Related

- [[job-run-safety-and-recovery]]
- [[coordinator-follow-up-run-recovery]]
- an internal note

## History

- 2026-05-16: Documented job completion notification gaps and restart-resume-same-session behaviour.
- 2026-05-16: Recorded the coordinator resume safety ladder and task resume nudge path.
- 2026-05-17: Fixed server-side coordinator auto-resume and related bookkeeping.
- 2026-05-20: Added auto-bump false-announcement suppression via an internal signal channel.
- 2026-05-21: Added lifecycle wake-ups, atomic `task_spawn_worker`, and synthetic-continuation rules after live coordination delays.
- 2026-07-24: Folded the 2026-07-22 restart-recovery note (commit `9343c3a70`). Recorded the fixed worker-recovery preference, its six-step ladder, the evidence requirement for a fresh spawn, and where the ladder is written across the resume prompt, `buildJobResumePrompt`, the force-loaded `job-coordinator` skill, the `task_spawn_worker` description, the `worker_list` staleness window and `startupRecovery`'s nudge-versus-reset split. Corrected the note's `oc_agent_chat` resume call to the current `teammate({ action: "send", sessionKey, message })`; narrowed the note's "coordinator recovery" wording claim to `startupRecovery` only, since `resetTask` still says "re-assignment". Cross-linked [[job-run-safety-and-recovery]], [[coordinator-follow-up-run-recovery]], an internal note.
- 2026-07-24: Commit `9cf84f83d` ("Unify agent messaging through teammate") migrated the resume prompt, the last holdout, so the whole coordinator surface now resumes an ended worker with `teammate({ action: "send", sessionKey, message })` and `agent_chat` is gone from `plugin/` (it survives only as the deprecation-warning wrapper in `agent-chat-tool.ts`). Rewrote the stale Gotcha that still called the resume prompt unmigrated, and named the `teammate` resume call in step 4 of the six-step ladder to match `job-coordinator/SKILL.md` step 4.
- 2026-07-25: Commit `0ec705ac2` removed the blanket `worker_status` + `oc_session_status` + `session_digest` inspection sequence from coordinator recovery. The durable worker ledger is now primary, `worker_status` is an optional point refresh, recent history is bounded and exceptional, and the authoritative recovery attempt is `teammate({ action: "send" })` before any fresh spawn. The same correction covers the resume prompt, force-loaded coordinator skill, specialist Flowdown coordinator and previous-coordinator prompt.
- 2026-08-21: Folded the August 16 cancellation/resume corrections. Cancelled work is revived through `job-revive.ts`; recovery never invents a run id, uses an existing worker where possible, and parks structural absence. Plan closure is gated by authoritative `plan.md`, and a taskless active run receives a dedicated freshness-aware wake. See [[job-run-safety-and-recovery]] and an internal note.
