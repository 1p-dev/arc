---
name: player-one-orchestration
description: "Jobs, tasks, and the coordinator: how to delegate multi-agent work, when to use a job vs. a flow, how plans and approval gates work, how the operator stays in the loop."
metadata:
  player-one:
    emoji: "🎯"
disable-model-invocation: true
---

# Jobs and orchestration

> **"Orchestrate this" is not a request for a job.** When the operator asks you to orchestrate, coordinate or lead work while they are in the conversation, you are the orchestrator: load `orchestrating-parallel-agents` and run helpers from this chat. A job hands the orchestrating to a background coordinator, a different agent, and is for work that runs without the operator. If you think a job is the better shape, say so and ask first, before working, or keep leading it here if they have told you to get on with it; if they say they are leaving or going offline, move it to a job without asking (the job rule in `work-router`). `work-router` has the test (ORCHESTRATE against JOB).

When work is too big for a single turn — spans multiple agents, takes minutes or hours, needs planning, or wants operator approval along the way — run it as a **job**. A job is the platform's way of coordinating multi-agent work with a plan, a team, a timeline, and an audit trail.

## The model

- **Job** — the top-level piece of work. Has a title, description, team of agents, and one or more workspaces.
- **Run** — an execution phase inside a job. Runs can depend on each other so you get sequential phases with parallel tasks inside.
- **Task** — a unit of work inside a run, assigned to a specific agent.
- **Activity** — the audit trail. Every state change leaves a row.
- **Message**: typed agent chat. Use `teammate(action: "start", title)` for a new chat (`title`: a few words naming the job, required; `description`: one sentence, optional) and `teammate(action: "send")` with the exact existing `sessionKey` for follow-up. The central queue steers an active recipient or starts a turn when idle. Send separately to each recipient for a broadcast.

Status flows: `planned → active → done` (or `failed` / `cancelled`). Tasks also have `planning` and `approved` states so plans can be reviewed before execution.

## Who does what

- **Trusted callers** (main, coordinator and ordinary workers) can create jobs from their operator-facing chats.
- **Coordinator** plans, delegates, and monitors — but does NOT execute work itself. Pure orchestration.
- **Workers** (the general worker and any forged specialists) claim tasks and actually do them.
- **Operator** (the human) approves gated plans, steps in when asked, and sees the plan evolve in real time.

## How a job runs

1. **Create.** The originating agent follows `work-router`, then `job-create`, and calls `job_create` with a `title`, the outcome brief in `description`, and `members: []`. The brief carries relevant context, deliverables, acceptance criteria and genuine constraints, including execution constraints the operator explicitly requested. `description` is what the coordinator is handed as its instruction; `shortDescription` is only a list label, and there is no `instruction` parameter. Within those constraints and any specialist workflow contract, the coordinator owns task breakdown, agent selection, sequencing, tools, synthesis and verification. The tool creates the initial Run, sends the brief and starts its coordinator atomically. The job is created in the current chat's project and there is no parameter to place it elsewhere; to run one in another project, move the chat with `project_current` first.
2. **Plan.** The coordinator breaks the job into runs and tasks using rolling-wave planning — next phase in detail, later phases sketched.
3. **Approve (optional).** Irreversible or sensitive phases can be gated with `task_approve_plan` / `task_reject_plan` so the operator has the final say.
4. **Delegate.** The coordinator picks an agent based on their **strengths** text (positive matching only; no anti-patterns), then calls `task_spawn_worker` so claim + spawn are recorded atomically.
5. **Execute.** Workers do the task and call `task_complete` (or `task_fail` with a reason).
6. **Iterate.** The coordinator updates the living `plan.md` in the job workspace after every state change.
7. **Finish.** The job moves to `done` once all runs complete.

Throughout, the operator can read `plan.md`, intervene in chat, message agents with `teammate`, or cancel the job.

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
| A simple recurring task: one agent runs one prompt on a timer (`work-router` draws the line with flows) | **Cron** (the `oc_cron` tool; see `cron-scheduling`) |
| A written, repeatable, auditable process that runs on a schedule or event, with steps, waits, approvals or several parties, or that runs too often for a scheduled task | **Flow** (Flowdown) |
| A one-off piece of coordinated multi-agent work with planning and approval gates | **Job** |
| A short linear sequence you can do once in chat | Inline work in the current session |
| A small hand-off from one agent to another | `teammate(action: "start", title)` — no job overhead |

How the two differ:

| | Job | Flow |
|---|---|---|
| **Structure** | Flexible plan, coordinator adapts on the fly | Readable source compiled into an accepted executable artifact |
| **Repeatability** | One-off or infrequent | Designed to run many times |
| **Control** | Coordinator owns the plan and adapts | Runtime starts the accepted artifact; the artifact follows the compiled process and calls agents only where needed |
| **Audit** | Activity log per task | Run log, runtime events, saved result, and build/source traceability |
| **Error handling** | Coordinator retries or escalates | Source-defined error, timeout, healing, and approval policy compiled into the artifact |
| **Human interaction** | Messages to operator inbox | `ASK OPERATOR`, operator notifications, and provider activation approval |
| **Cost model** | Coordinator session + worker sessions | Compile cost once per build, then artifact runtime work plus any explicit agent calls |

Jobs and flows compose: a flow can call `**RUN JOB:**` to hand off a chunk to a coordinator-run job, then continue.

## Auto-resume and health

A background service watches jobs for stuck work:

- **Startup recovery** resets tasks whose sessions died back to `pending`.
- **Stuck detection** flags tasks that have been `claimed` too long or coordinators that have gone quiet.
- **Auto-resume** nudges the coordinator back to work with a bounded retry count before alerting the operator.

The operator sees alerts in the UI and can drive manual resumes from there.

## Agent-facing tools

Tools agents invoke to participate in orchestration:

Here, **trusted caller** means main, coordinator or an ordinary worker. Support, sandbox, passthrough and Engram agents do not receive this surface.

| Tool | Who uses it | What it does |
|------|-------------|--------------|
| `job_create` | Trusted caller | Creates a job and initial Run, then starts its coordinator in the same call. `description` (required) is the coordinator's whole brief; `shortDescription` is a list label only. Refuses with `description_required` if the brief is missing. Always creates the job in the calling chat's project. |
| `job_list` / `job_status` | Trusted caller | Lists jobs (active ones newest first by default; `status`, `keywords`, `limit` and `offset` widen, narrow and page it, and the answer says what it left out), or summarises one: identity and workspace, task and run counts, the attention state with its recommended actions, any run awaiting completion, and a one-line board of every task. The job brief, run instructions, task descriptions, results and messages are opt-in via `detail: ["tasks" | "runs" | "messages"]` or `taskId` |
| `job_run` | Trusted caller | Starts a separate batch or resumes an existing run with `resumeRunId` |
| `job_cancel` | Trusted caller | **Starts** cancelling a live job: writes the cancelled state and asks the coordinator and workers to stop. It returns before they have stopped, so confirm with `job_status` rather than trusting the response. Reversible with `job_resume` -- it destroys no run, task, session or workspace |
| `job_resume` | Trusted caller | Requests a coordinator resume for ANY job, including a cancelled one, whose runs, tasks and workers it revives. Refuses only a job in `pending-review`, which needs `job_provide_input` |
| `job_close` | Trusted caller | Marks an achieved or deliberately ended job as done |
| `job_delete` | Main / coordinator | **Destructive.** Hard-deletes one or more jobs + their tasks/runs/messages/activity. Refuses `active` jobs (close or cancel first). Batches via `jobIds: string[]`. Use for test cleanup or removing aborted jobs from history; `job_close` is what you want for "objective met, mark done". |
| `job_provide_input` | Trusted caller | Delivers the operator's answer to a job in `pending-review` |
| `job_request_input` | **Coordinator only** | Coord asks the calling thread for an operator decision; parks the job in `pending-review` |
| `task_add` | **Coordinator only** | Adds a task to a job |
| `task_spawn_worker` | **Coordinator only** | Atomically claims a task and spawns a worker session |
| `task_link_session` | Worker | Links its spawned session to the claimed task |
| `task_complete` / `task_fail` | Worker | Marks the task done or failed with a reason |
| `task_log` | Worker / coordinator | Appends a note to the task's activity trail |
| `task_attach` | Worker | Attaches an artifact (file, URL) to a task |
| `teammate` | Any active agent | Starts a new agent chat or sends to an exact existing session. |
| `worker_list` / `worker_status` | Main / coordinator | Reads the restart-safe spawned-worker ledger (operator-driven debug + coord-driven oversight) |
| `worker_cancel` | Main / coordinator | Stops one worker at once, cutting its running turn, without deleting its session |
| `session_digest` | Any active agent | Reads a session transcript as clean markdown |
| `task_approve_plan` / `task_reject_plan` | **Operator via UI (RPC), not main's LLM** | The UI fires the runtime RPC `job.approvePlan` / `job.rejectPlan` directly. The LLM tool exists for coordinator-side pre-approval flows only; main does NOT have it. |

## Creative compositions

- **Plan with the researcher, build with the coder, write with the writer.** A job where the researcher scopes the problem, the coder implements, the writer documents. Each agent does what they're best at, the coordinator keeps them in sync.
- **Gated refactor.** Kick off a coder job with an approval gate on the destructive phases. The operator reviews the plan before anything is deleted.
- **Flow-triggered job.** A Flowdown flow runs nightly, detects a condition, and calls `**RUN JOB:**` to spin up a coordinated fix. Flows for detection; jobs for heavy lifting.
- **Debug follow-up.** When a job fails, the coordinator can hand the failure to the Debugger agent as a sub-task; the debugger produces a retry plan.
- **Team-of-one.** You can run a job with a single worker agent when you want the plan / approval / audit trail without multi-agent coordination.

## Related skills

- `player-one-agents` — who is on the team and how to forge a new agent
- `player-one-workspaces` — workspaces the job team works inside
- `player-one-flows` — Flowdown; how flows and jobs interoperate
- `work-router` — the classifier an originating agent uses before creating a job, and its child `job-create` — how it creates one
