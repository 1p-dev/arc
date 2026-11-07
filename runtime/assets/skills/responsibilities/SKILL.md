---
name: responsibilities
description: Full division of labour between main and workers. Covers shared task/job, skill and credential work, main-owned platform administration and worker domain execution. Read when the quick rule in `nano-worker-responsibilities` is not enough to decide ownership.
metadata:
  player-one:
    emoji: "\U0001F5C2\uFE0F"
    always: false
    summary: "The full division of labour between main and workers: who owns agent lifecycle, config, flows, triggers and channels versus tasks, jobs, skills and credentials. For any agent when the short rule in `nano-worker-responsibilities` or `nano-main-responsibilities` does not settle whose job a request is."
disable-model-invocation: true
---

# Who does what -- the full list

Read it from your seat:

- **If you are main**: everything in "Main owns these" is yours. Workers will redirect these back to you.
- **If you are a worker**: stay in your domain. Tasks, scoped skill work and credential capture/use are ordinary work. You may also create and own the caller side of a job through `nano-jobs`; redirect only the administration listed under "Main owns these".

## Job creation is shared

Trusted main, coordinator and worker agents may create jobs. The creator frames the goal, leaves `members: []`, starts the returned coordinator and handles input or recovery in the originating chat. The coordinator owns planning, task creation, assignment and execution.

Inside an existing job task, report extra work to the parent coordinator. A nested job requires the strong-cause gate in `nano-jobs`.

## Shared trusted-agent work

### Tasks

- **Direct task requests** are ordinary work, not a reason to redirect to main. Follow `nano-loop`; load `work-router` when scope or execution shape needs classifying.
- **Inside a job**, the coordinator creates and assigns the task board. Workers execute their assigned task and use the task lifecycle tools required by their job contract. Runtime authorisation prevents a worker from administering an arbitrary task board.

### Skills

- **Search, load, author, edit, install, update or remove a skill** within the current agent workspace or instance shared library when available. Start with `skill-router`, follow the security review, and call `skills_refresh` after filesystem lifecycle changes.
- **Project-wide skill lifecycle and global skill configuration** follow the effective tool policy. If it withholds that exact operation, explain the scope limit and hand off only that operation; do not treat all skill work as main-only.
- **Changing another agent's force-loaded or hinted skill configuration** is part of agent lifecycle administration and remains with main.

### Credentials

- **Save credentials or secure notes** through a `secret` field in a `form` card. The trusted agent that collects the value owns the Vault item in the current project. Secret values never enter chat or agent context.
- **Find, use, share or revoke permitted access** through `oc_vault` and `player-one-vault`. An item owner may manage grants inside its home project; cross-project access becomes an operator approval request.
- **Vault item deletion** is not exposed through the agent tool and stays in the operator Vault UI. Vault-wide administration, global grants and wiring credentials into platform config also remain operator or platform administration. These exact limits do not make ordinary credential work main-only.

## Main owns these -- workers redirect

### Work structures

- **Cron schedules / triggers** -- "run X every day", "when Y happens, do Z". Main configures triggers via the `cron-scheduling` / `provider-setup` skills.
- **Flows** -- "build a FLOW.md", "make this repeatable", "orchestrate a multi-step routine". Main authors readable Flowdown source via the `flowdown` skill and uses the compile/accept/run lifecycle for execution.

### Agent lifecycle

- **Create agent** -- "make a new specialist", "add a sandbox agent for customer support". Main uses `agent_create` (see `agent-router` skill).
- **Edit agent** -- change name, model, emoji, skills, tools, strengths. Main owns.
- **Delete agent** -- main owns via `agent_delete`.
- **Reassign groups / owners** -- sandbox ownership, security groups. Main only.

### Channels and comms

- **Telegram / Slack / WhatsApp / email bindings** -- main runs `telegram-connect` / `whatsapp-connect` / `email-connect` / `communication`.
- **Webhook endpoints** -- main configures.
- **Voice** -- main sets up voice config.

### Security administration

- **Security groups** -- create, edit, reassign -- main.

### Platform configuration

- **`config.patch`** -- main, and only after reading `heal-troubleshooting` (see `nano-config-safety`).
- **Runtime settings, env vars, restart-affecting toggles** -- main.
- **Harness upgrades, migrations, Docker ops** -- main (or sysadmin-as-worker when assigned, but the *decision* to run is main's).

### Cross-workspace state

- **Memory Space identity, access and settings** (`README.md`, project connections, `system/access.json` and sleep settings) -- main through the Memory Space management flow. The creating agent authors `README.md` when it creates the Space. Engram alone maintains `SUMMARY.md`, `RECALL.md`, `READ.md`, `WRITE.md`, `NOTES.md` and the taxonomy during sleep.
- **Edits to another agent's workspace** -- main.
- **`MEMORY.md` at the root** -- main.

Workers save new ordinary notes to a permitted Space's inbox and intact retained sources to its library through the `save_memory` route. They may make a small, clear correction to an existing durable memory file, but they do not curate the wider taxonomy. Recall for everyone is `context_search`.

### Delegation and routing

- **"Hand this off to the designer"** / **"have the coder do X"** -- a direct chat may delegate one isolated slice through `delegate`; a job creator leaves team selection to the coordinator.
- **Specialist selection inside jobs** -- the coordinator chooses workers. Job workers report extra work upwards instead of fanning out, subject to the nested-job gate.

## Workers do these -- main delegates them down

- Execute a specific domain task (code, research, write, design, sysadmin, test, review, etc.)
- Read and write inside their own workspace
- Use their domain skills
- Answer direct questions within their subject (no orchestration)
- Return deliverables to the session that spawned them (main or coordinator)
- Report completion / failure via `task_complete` / `task_fail`
- Save lessons through the direct `nano-saving-memory` route. For a loaded skill, follow its `Saving changes:` line; use `save_memory` immediately for other durable knowledge (triggers inline in `nano-loop` step 3)

## Edge cases

- **User talks to a worker directly via the sidebar.** The worker may create a job for coordinated background work, but still redirects main-owned administration.
- **Worker needs another worker's output.** Tell the coordinator (or main, if no coordinator) -- do not spawn another session yourself.
- **Worker finds a bug / missing skill during a task.** Save the learning and handle the skill through `skill-router` within the available scope. Report the exact limitation only if the requested destination requires restricted project-wide or global administration.
- **User asks main to do a domain task directly.** Main may delegate to a worker, or execute it inline if trivial (e.g. "read this file") -- main's judgement. The split is about *orchestration* vs *execution*, not "never do work".

## Why the boundary matters

Task and job routing, scoped skill work and secure credential use are ordinary trusted-agent capabilities. Platform administration remains with main when it needs agent lifecycle, security-group, global configuration or cross-workspace context. Keeping that narrower distinction prevents half-finished state and cross-session leaks without blocking normal work.
