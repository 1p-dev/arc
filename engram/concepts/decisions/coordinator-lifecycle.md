---
created: 2026-02-23
updated: 2026-08-16
---
# Coordinator-Owned Task Lifecycle

The team coordinator owns the full task lifecycle when delegating work to sub-agents. Sub-agents never use team tools directly -- they just do their work and return results.

## Problem

Sub-agents spawned via `sessions_spawn` do not call `task_claim`, `task_complete`, or `task_fail`. They work directly and return results through Player One's auto-announcement. This meant tasks stayed in "pending" status, the activity timeline was empty, and sessions were never linked to tasks.

## How Player One sub-agent communication works

`sessions_spawn` is **non-blocking**. Returns immediately with `{ status, childSessionKey, runId }`. The sub-agent runs asynchronously in its own session. On completion (natural or timeout), Player One auto-announces the result back to the spawner's chat as a system message containing:
- Result text
- Status (completed / failed / timed out)
- Token stats

The spawn response includes a prompt note: "auto-announces on completion, do not poll/sleep."

Manual status checks available via `/subagents list`, `/subagents info <id>`, `/subagents log <id>`.

## Solution

Updated `plugin/src/team-prompt.ts`. The coordinator follows this sequence:

1. **Before spawn:** `task_claim` -- marks task in-progress, emits activity
2. **Spawn:** `sessions_spawn` targeting the assigned agent
3. **After spawn:** `task_link_session` with `childSessionKey` from spawn response
4. **On announcement:** `task_complete` or `task_fail` based on result status

All four modes updated: captain, parallel, pipeline, delegate. The "How to Use the Team" prompt section was replaced with a "Delegation Workflow" section.

## Rationale

Coordinator-managed over sub-agent self-service because:
- Sub-agents do not need team awareness -- simpler agent prompts
- Activity timeline always gets populated
- Session linking happens reliably
- Single point of lifecycle control

## Commit

`7a6f42c` -- fix: coordinator owns task lifecycle instead of sub-agents

## Extension -- Auto-resume after retry

The coordinator-owned lifecycle created a new problem: after a task is retried, the coordinator session has ended. Nobody processes the escalation mailbox message. Fixed by auto-resuming the coordinator in a dedicated session. See [auto-resume decision](auto-resume-dedicated-sessions.md).

## Belt-and-braces completion (added 2026-02-24)

After fixing sub-agent tool visibility, the system now supports belt-and-braces completion: sub-agents call `task_complete`/`task_fail` themselves AND the coordinator verifies via `team_status` after the announcement. This is more robust than coordinator-only lifecycle management. See [sub-agent tool visibility](../problems/sub-agent-tool-visibility.md).

## Autonomous delegation (updated 2026-02-25)

The coordinator prompt was updated to delegate immediately without asking for permission. Previous wording asked the user to confirm before spawning sub-agents. New wording: "delegate immediately -- do not ask for confirmation" with "Never ask the user for permission to proceed" in the CRITICAL section. This is essential for unattended operation.

## task_complete vs task_fail prompt discipline (added 2026-02-26)

The coordinator prompt was updated with an explicit decision tree for choosing between `task_complete` and `task_fail`. Root cause: agents were calling `task_complete` even on errors, treating it as a generic "finished" signal.

Decision tree injected into `buildJobSystemPrompt` and `buildJobResumePrompt` in `runtime/src/jobs/model/prompt.ts`:

> Before ending, decide: did every part succeed without errors? YES -> task_complete. NO -> task_fail if any of: error/exception, missing file/resource, non-zero exit code, wrong output, partial completion, skipped requirement.

`task_fail` has no status guard at the DB layer -- it overwrites any status. `task_complete` requires `claimed`. Prompt is the only enforcement point.

## End-of-job learning gate (added 2026-04-14)

Step 6 of `coordinator-system.md` was rewritten from a one-line afterthought into a structured ACT-don't-reflect gate, modelled on `plugin/skills/flowdown-executor/SKILL.md:102-166`.

### Ordering: run_complete fires before Step 6

`run_complete` is now called at the end of Step 5 (Verify & Deliver), before the learning pass. The parent thread that spawned the coordinator is waiting on `run_complete`; running learning first would delay delivery for the full duration of the reflection pass. The coordinator session remains alive after `run_complete`, which is enough to complete the learning gate.

### 7 coordinator finding categories

1. Delegation / agent-selection mistakes
2. Skill inaccuracies (surfaced by workers)
3. Engram staleness
4. Tool / gateway gotchas
5. Missing capabilities (credentials, config, services)
6. Operator preferences discovered during the job
7. Coordination lessons (parallelism caps, handoff patterns, plan.md structure)

### Action table

| Finding | Action |
|---|---|
| Skill inaccuracy (small safe edit) | FIX: edit skill directly |
| Engram stale / wrong | FIX: edit `engram/memory.md` or concept file |
| Operator preference / coordination lesson / project fact | `session_digest(sessionKey: "self")` then spawn Engram (don't wait) |
| Missing credential / config / service | ALERT operator via `teammate_message` |
| Gateway / plugin / engine bug | NOTE at `engram/inbox/<date>-engine-<slug>.md` with `jobId` + `runId` |
| Larger / controversial skill edit | Drop inbox note for learning agent |
| Nothing worth capturing | Skip -- silence is a valid answer |

Preference order: fix > spawn Engram > alert operator > inbox note. Inbox is for human triage, not a dumping ground.

Every inbox file the coordinator writes must include `jobId` and `runId` for traceability.

The enforcement principle mirrors flowdown-executor: describing findings in chat without taking one of the actions above is a bug.

## Worker Monitoring And Steering

Coordinators can inspect and steer workers they spawned. The session tree gives
them `oc_sessions_list`, `oc_sessions_history`, and `oc_sessions_send` over
child worker sessions. A coordinator should use a light phase-boundary or
trouble-signal loop to inspect in-flight workers, correct a running worker with
`oc_sessions_send` when it is going wrong, and only redispatch after a worker
has ended. Treat this as skill guidance, not a missing platform capability.

Worker spawn headers must carry the server-resolved job workspace contract and
must require loading the `job-worker` contract skill before linking the session.
The contract skill is not auto-loaded, but it is what tells workers to claim,
write through workspace tools, and close correctly.

Coordinator and worker runs retain ownership of shell completion. Their subagent session keys cannot register the ordinary interactive exec completion callback. If a command reaches its yield boundary, keep the run active and use bounded `process` polling before completing or failing the task. Handing the wait to an interactive-chat callback would break the coordinator-owned lifecycle. See an internal note and an internal note.

## Plan state-machine refusals

A plan-tool refusal is a routing decision, not a terminal dead end. The state machine must return a machine-readable `nextAction`, and the central task-plan router owns what happens next. In particular, when an approved task has lost or reset its worker, the next action is to spawn the worker; resubmitting the plan only repeats the refusal. Keep prompt prose descriptive and make the executable transition come from the state machine. See an internal note.

## Run Continuations

A coordinator follow-up for work in its own completed run should add tasks to
that same run. `task_add` reopens a done run; creating a fresh run from inside
the old coordinator loses context and can hit cross-run mutation guards.

## History

- 2026-02-23: Implemented coordinator-owned lifecycle after discovering sub-agents skip team tools
- 2026-02-23: Extended with auto-resume coordinator after retry and dedicated session keys
- 2026-02-24: Central orchestration service adds automatic detection and recovery of stuck tasks. See [orchestrator service](orchestrator-service.md)
- 2026-02-24: Belt-and-braces completion enabled after sub-agent tool visibility fix
- 2026-02-25: Coordinator made autonomous -- delegates immediately without asking permission
- 2026-02-26: task_complete vs task_fail prompt rewritten as decision tree -- agents were always calling task_complete; fix applied to both system and resume prompts
- 2026-03-09: Setup & Plan task added as mandatory first action; verification step (Step 5) added before run_complete
- 2026-03-09: sessions_spawn mode="session" prohibited; general agent for planning; token efficiency rules in planner skill
- 2026-03-09: Coordinator prompt sync requirement documented -- job-prompt.ts inline prompt must match coordinator SKILL.md
- 2026-03-12: Consolidated coordinator, planner, and plan-format into single `plugin/prompts/coordinator-system.md`; deleted job-coordinator skill, job-planner skill, and plan-format.md; eliminated double-injection bug
- 2026-03-12: Added failure classification (infrastructure/capability/task) to prevent wrong-agent retry rotation
- 2026-03-12: Added deliverable surfacing requirements to both worker skill and coordinator prompt
- 2026-03-24: Fixed session key mismatch for agent-path job creation: `sessions_spawn` patched in an earlier fork to accept custom `sessionKey`; `job_create`/`job_run`/`run_start` now return sessionKey in payload; `setupTaskId` passthrough fixed in `before_prompt_build`
- 2026-04-02: Workspace link enforcement: three-point reinforcement (coordinator-system.md Step 5, workspace_write_file hint, run_complete hint) after coordinators ignored skill-only instructions. `job-prompt.ts` updated to pass `previousSessionKey` to resume prompt builder.
- 2026-04-14: Step 6 rewritten as ACT-don't-reflect learning gate; run_complete moved to Step 5 so parent thread unblocks immediately; 7 finding categories + action table added.
- 2026-06-25: Added worker inspect/steer capability, required worker contract
  loading, and same-run follow-up guidance.
