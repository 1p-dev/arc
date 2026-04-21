---
name: agency-orchestration
description: "Job orchestration system: jobs, tasks, runs, coordinator agent, planning, delegation, auto-resume."
metadata:
  openclaw:
    emoji: "🎯"
disable-model-invocation: true
---

# Job Orchestration

The orchestration system manages multi-agent work through jobs, tasks, and runs. A coordinator agent plans and delegates; worker agents execute. The system follows the community RFC `openclaw/openclaw#10036` data model.

## Data model

### Jobs

Top-level work unit. Created by `job_create` tool or `job.run` gateway RPC.

```
Job {
  id, title, description, status, strategy,
  team: AgentRef[],           # agents assigned to the job
  workspaces: WorkspaceRef[], # workspace references (provider, uri, mountPath, workspaceId, basePath)
  orchestrator?: {            # auto-resume state
    needsResume?, needsResumeReason?, needsResumeSince?,
    lastResumedAt?, resumeAttempts?
  },
  createdAt, updatedAt
}
```

**Status flow**: `planned` -> `active` -> `done` / `failed`

### Tasks

Individual units of work within a job.

```
Task {
  id, jobId, title, description, status, assignedAgent?,
  workspaceIndexes?: number[],  # which job workspaces this task can access
  parentTaskId?,                # for sub-tasks
  createdAt, updatedAt
}
```

**Status flow**: `pending` -> `claimed` -> `done` / `failed` (also: `planning`, `approved`)

### Runs

Execution phases within a job. Support dependencies for sequencing.

```
Run {
  id, jobId, title, status, phase?,
  dependsOn?: string[],  # run IDs that must complete first
  createdAt, updatedAt
}
```

**Status flow**: `planned` -> `active` -> `done` / `failed`

### Activities

Audit trail. All state-changing tools + gateway approve/reject handlers emit activities automatically. `task_claim` auto-links sessions via `ctx.sessionKey`.

### Messages (Mailbox)

Inter-agent communication within a job. Sent via `teammate_message` / `broadcast` tools. `"operator"` is a sentinel for messages to the human.

## Storage

SQLite database at `~/.openclaw/jobs/orchestration.db`. 6 tables: `jobs`, `tasks`, `runs`, `activities`, `messages`, `meta`. Uses `node:sqlite` `DatabaseSync` API (Node 22+). Complex objects stored as JSON text columns. No foreign key constraints (application logic manages integrity).

## Coordinator agent

The coordinator is a dedicated agent (`role: "coordinator"`) that orchestrates jobs. It does NOT do work itself -- it plans, delegates, and monitors.

### Core principles

1. **Fire-and-forget dispatch** -- spawn a worker, move on to the next task
2. **Continuous activity** -- always be spawning, checking, or planning
3. **Persistent retry** -- retry failed tasks up to limits before escalating
4. **Complete tracking** -- update plan.md after every state change

### Planning protocol

- **Rolling-wave methodology**: plan the next phase in detail, sketch later phases
- **Pipeline decomposition**: break work into sequential phases (runs) with parallel tasks within each
- **Approval gates**: irreversible phases require operator approval via `task_approve_plan` / `task_reject_plan`
- **Living plan**: `plan.md` in the job workspace is the source of truth, updated after every task completion

### Task lifecycle (coordinator-owned)

1. Coordinator selects agent based on strengths (capabilities matching via `profile.json`)
2. Calls `task_claim` (marks task as `claimed`, links session)
3. Calls `sessions_spawn` with task context and sessionKey
4. Worker executes, calls `task_complete` or `task_fail`
5. Coordinator verifies completion, updates plan

### Agent selection

Strengths-only routing. Each agent has a `profile.json` with strengths. The coordinator matches task requirements to agent strengths. No anti-patterns or capability lists -- just positive matching.

## Central orchestration service

Background service that detects and recovers stuck work. Architecture: "service = brain, UI = muscle".

- **Startup recovery**: resets `claimed`/`planning` tasks from dead sessions to `pending`/`approved`
- **30s poll cycle**: detects stuck claimed (>10min), stuck planning, unhandled failures, idle coordinators
- **Auto-resume**: sets `needsResume` flag on the job; UI polls `job.healthCheck` every 15s and fires coordinator resumes
- **Cooldown**: 90s between resume attempts, max 3 before operator alert

## Gateway RPC methods

| Method | Purpose |
|--------|---------|
| `job.list` | List all jobs (returns plain array) |
| `job.get` | Get job with tasks, messages, runs (returns `{ job, tasks, messages, runs }`) |
| `job.run` | Start a job -- returns `{ coordinatorAgentId, prompt, sessionKey }` (two-step pattern: UI fires the agent call) |
| `job.healthCheck` | Returns alerts for jobs needing resume |
| `team.retryTask` | Reset failed task with escalation to coordinator |
| `team.operatorInbox` | Cross-team scan for messages to "operator" |

## Agent tools (orchestration)

| Tool | Used by | Purpose |
|------|---------|---------|
| `job_create` | Main agent | Create a new job (auto-runs after 30s delay) |
| `job_status` | Any | Get job status and task summary |
| `task_add` | Coordinator | Add a task to a job |
| `task_claim` | Coordinator | Claim a task for a worker |
| `task_complete` | Worker | Mark task as done |
| `task_fail` | Worker | Mark task as failed with reason |
| `task_log` | Any | Add activity log to a task |
| `task_attach` | Worker | Attach an artifact to a task |
| `sessions_spawn` | Coordinator | Spawn a worker session |
| `session_digest` | Any | Read session transcript (clean markdown) |
| `teammate_message` | Any | Send a message to another agent |
| `broadcast` | Coordinator | Send a message to all agents on a job |

## Key files

- `plugin/src/registry.ts` -- job/task/run persistence (SQLite)
- `plugin/src/job-prompt.ts` -- coordinator system prompt builders
- `plugin/prompts/coordinator-system.md` -- coordinator prompt template
- `plugin/src/tools/` -- individual tool implementations
- `plugin/workspace-templates/coordinator/AGENTS.md` -- coordinator bootstrap
