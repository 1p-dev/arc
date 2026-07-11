---
name: easy-orchestration
description: "Jobs, tasks, and the coordinator: how to delegate multi-agent work, when to use a job vs. a flow, how plans and approval gates work, how the operator stays in the loop."
metadata:
  openclaw:
    emoji: "🎯"
disable-model-invocation: true
---

# Jobs and orchestration

When work is too big for a single turn — spans multiple agents, takes minutes or hours, needs planning, or wants operator approval along the way — run it as a **job**. A job is the platform's way of coordinating multi-agent work with a plan, a team, a timeline, and an audit trail.

## The model

- **Job** — the top-level piece of work. Has a title, description, team of agents, and one or more workspaces.
- **Run** — an execution phase inside a job. Runs can depend on each other so you get sequential phases with parallel tasks inside.
- **Task** — a unit of work inside a run, assigned to a specific agent.
- **Activity** — the audit trail. Every state change leaves a row.
- **Message**: typed team chat within the job. A direct `teammate_message` wakes an idle recipient or queues behind its active turn. Use `oc_subagents steer` when urgent work must interrupt a running recipient. A `teammate_broadcast` is a non-waking post for each recipient's next turn. The mailbox is an audit view, not a queue agents need to poll.

Status flows: `planned → active → done` (or `failed` / `cancelled`). Tasks also have `planning` and `approved` states so plans can be reviewed before execution.

## Who does what

- **Main** creates jobs on the user's behalf.
- **Coordinator** plans, delegates, and monitors — but does NOT execute work itself. Pure orchestration.
- **Workers** (Jake, Iris, Zoe, Mia, Rex, Sam, etc.) claim tasks and actually do them.
- **Operator** (the human) approves gated plans, steps in when asked, and sees the plan evolve in real time.

## How a job runs

1. **Create.** Main calls `job_create` with a title, description, and initial team. The job inherits the current chat's project; use `project_list` and pass `project_id` only to target another.
2. **Plan.** The coordinator breaks the job into runs and tasks using rolling-wave planning — next phase in detail, later phases sketched.
3. **Approve (optional).** Irreversible or sensitive phases can be gated with `task_approve_plan` / `task_reject_plan` so the operator has the final say.
4. **Delegate.** The coordinator picks an agent based on their **strengths** text (positive matching only; no anti-patterns), then calls `task_spawn_worker` so claim + spawn are recorded atomically.
5. **Execute.** Workers do the task and call `task_complete` (or `task_fail` with a reason).
6. **Iterate.** The coordinator updates the living `plan.md` in the job workspace after every state change.
7. **Finish.** The job moves to `done` once all runs complete.

Throughout, the operator can read `plan.md`, intervene in chat, send messages to specific agents (`teammate_message`) or all of them (`teammate_broadcast`), or cancel the job.

## When to use a job

Use a job when the work:

- Involves **two or more agents** with different strengths
- Spans **multiple phases** that depend on each other
- Needs an **approval gate** from the operator
- Should leave a **full audit trail** (who did what, when)
- Might take **longer than a single chat turn**

Use a quick chat handoff or a Flowdown flow when the work is smaller or more repeatable.

## Job vs. flow — how to choose

| You want… | Use |
|-----------|-----|
| A simple recurring task: one agent runs one prompt on a schedule, at low frequency | **Cron** (the `cron` tool; see `cron-scheduling`) |
| A written, repeatable, auditable process that runs on a schedule or event, especially if it is used a lot, loops, or needs ordering / approvals / multi-party steps | **Flow** (Flowdown) |
| A one-off piece of coordinated multi-agent work with planning and approval gates | **Job** |
| A short linear sequence you can do once in chat | Inline work in the current session |
| A small hand-off from one agent to another | `oc_sessions_spawn` — no job overhead |

Jobs and flows compose: a flow can call `**RUN JOB:**` to hand off a chunk to a coordinator-run job, then continue.

## Auto-resume and health

A background service watches jobs for stuck work:

- **Startup recovery** resets tasks whose sessions died back to `pending`.
- **Stuck detection** flags tasks that have been `claimed` too long or coordinators that have gone quiet.
- **Auto-resume** nudges the coordinator back to work with a bounded retry count before alerting the operator.

The operator sees alerts in the UI and can drive manual resumes from there.

## Agent-facing tools

Tools agents invoke to participate in orchestration:

| Tool | Who uses it | What it does |
|------|-------------|--------------|
| `job_create` | Main | Creates a new job in the current chat's project and starts the coordinator. Accepts `project_id` for another project. |
| `job_status` | Any | Summary of a job plus task states |
| `job_cancel` | Main / coordinator | Cancels a live job and sends cooperative stop messages to known workers |
| `job_resume` | Main / coordinator | Requests a coordinator resume for an active job |
| `job_delete` | Main / coordinator | **Destructive.** Hard-deletes one or more jobs + their tasks/runs/messages/activity. Refuses `active` jobs (close or cancel first). Batches via `jobIds: string[]`. Use for test cleanup or removing aborted jobs from history; `job_close` is what you want for "objective met, mark done". |
| `job_provide_input` | Main | Delivers the operator's answer to a job in `pending-review` |
| `job_request_input` | **Coordinator only** | Coord asks the calling thread for an operator decision; parks the job in `pending-review` |
| `task_add` | **Coordinator only** | Adds a task to a job |
| `task_spawn_worker` | **Coordinator only** | Atomically claims a task and spawns a worker session |
| `task_link_session` | Worker | Links its spawned session to the claimed task |
| `task_complete` / `task_fail` | Worker | Marks the task done or failed with a reason |
| `task_log` | Worker / coordinator | Appends a note to the task's activity trail |
| `task_attach` | Worker | Attaches an artifact (file, URL) to a task |
| `oc_sessions_spawn` | Main / coordinator | Spawns a sub-session (main spawns the coord; coord spawns workers via `task_spawn_worker`) |
| `worker_list` / `worker_status` | Main / coordinator | Reads the restart-safe spawned-worker ledger (operator-driven debug + coord-driven oversight) |
| `worker_cancel` | Main / coordinator | Requests one worker to stop without deleting its session |
| `session_digest` | Any active agent | Reads a session transcript as clean markdown |
| `teammate_message` | Any active agent | Sends a direct typed message through the recipient's normal follow-up queue. An idle recipient wakes immediately; a busy one processes it after current work. Replies use the sender's same queue. Use `oc_subagents steer` when urgent work must interrupt a running recipient. |
| `teammate_broadcast` | Coordinator | Posts the same non-waking typed message to every other agent on a job for their next turn. |
| `task_approve_plan` / `task_reject_plan` | **Operator via UI (RPC), not main's LLM** | The UI fires the gateway RPC `job.approvePlan` / `job.rejectPlan` directly. The LLM tool exists for coordinator-side pre-approval flows only; main does NOT have it. |

## Creative compositions

- **Plan with Iris, build with Jake, write with Mia.** A job where the researcher scopes the problem, the coder implements, the writer documents. Each agent does what they're best at, the coordinator keeps them in sync.
- **Gated refactor.** Kick off a coder job with an approval gate on the destructive phases. The operator reviews the plan before anything is deleted.
- **Flow-triggered job.** A Flowdown flow runs nightly, detects a condition, and calls `**RUN JOB:**` to spin up a coordinated fix. Flows for detection; jobs for heavy lifting.
- **Debug follow-up.** When a job fails, the coordinator can hand the failure to the Debugger agent as a sub-task; the debugger produces a retry plan.
- **Team-of-one.** You can run a job with a single worker agent when you want the plan / approval / audit trail without multi-agent coordination.

## Related skills

- `easy-agents` — who is on the team and how to forge a new agent
- `easy-workspaces` — workspaces the job team works inside
- `easy-flows` — Flowdown; how flows and jobs interoperate
- `work-router` — the routing skill coordinators use to pick the right tier
