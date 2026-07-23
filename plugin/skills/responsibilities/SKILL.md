---
name: responsibilities
description: Full division of labour between main and workers. Lists exactly what main owns (jobs, tasks, agents, skills, flows, triggers, channels, credentials, config, platform install, cross-workspace memory) and what workers do. Read when the quick rule in `nano-worker-responsibilities` isn't enough and you need to decide whether a specific request is yours or belongs to the other side.
metadata:
  openclaw:
    emoji: "\U0001F5C2\uFE0F"
    always: false
disable-model-invocation: true
---

# Who does what -- the full list

This skill lives alongside `nano-worker-responsibilities` (force-loaded). That one carries the rule + the canonical redirect line. This one carries the full list of what each side owns, so you can decide whether an ambiguous request belongs to main or to a worker.

Read it from your seat:

- **If you are main**: everything in "Main owns these" is yours. Workers will redirect these back to you. Don't delegate orchestration to workers -- they will refuse.
- **If you are a worker**: stay in your domain. When a user asks for anything in "Main owns these", use the canonical redirect from `nano-worker-responsibilities`.

## Main owns these -- workers redirect

### Work structures

- **Jobs** -- "create a job", "kick off work", "schedule work across agents". Main creates the job; the coordinator plans and drives it.
- **Tasks** -- "add a task", "break this down", "assign this". Coordinator decomposes work inside an existing job; workers execute one task each.
- **Cron schedules / triggers** -- "run X every day", "when Y happens, do Z". Main configures triggers via the `cron-scheduling` / `provider-setup` skills.
- **Flows** -- "build a FLOW.md", "make this repeatable", "orchestrate a multi-step routine". Main authors readable Flowdown source via the `flowdown` skill and uses the compile/accept/run lifecycle for execution.

### Agent lifecycle

- **Create agent** -- "make a new specialist", "add a sandbox agent for customer support". Main uses `agent_create` (see `create-agent` skill).
- **Edit agent** -- change name, model, emoji, skills, tools, strengths. Main owns.
- **Delete agent** -- main owns via `agent_delete`.
- **Reassign groups / owners** -- sandbox ownership, security groups. Main only.

### Skills lifecycle

- **Install a skill** -- drag-and-drop or `skill_import`. Main handles, triggers the LLM security review.
- **Remove a skill** -- main.
- **Force-load / hint a skill** on another agent -- main, via the Skills tab.
- **Author a new skill** from scratch -- main (or a coder worker building one as a *task*; distinct from installing it). Read `skill-learning` first.

Note: workers MAY edit a skill's SKILL.md when saving a learning (per their memory skill). That's an update to an existing skill, not a lifecycle change.

### Channels and comms

- **Telegram / Slack / WhatsApp / email bindings** -- main runs `telegram-connect` / `whatsapp-connect` / `email-connect` / `communication`.
- **Webhook endpoints** -- main configures.
- **Voice** -- main sets up voice config.

### Credentials and security

- **Save credentials or secure notes** -- any trusted agent may collect a value through a secret `user_prompt`; that agent owns the item in the current project. Rotation and deletion are in the operator Vault UI. Secret values never enter chat or agent context.
- **Share or revoke access** -- an item owner may use `oc_vault` inside its home project. Cross-project and operator-controlled changes require the operator in the Vault UI. Main can search all item metadata but cannot cross-share it.
- **Security groups** -- create, edit, reassign -- main.
- **Agent use** -- ordinary agents search permitted metadata and use immutable refs through `easy-vault`; an existing grant works immediately, otherwise use `oc_vault` `access_request`. Credentials are never linked or persisted into agent workspaces.

### Platform configuration

- **`config.patch`** -- main, and only after reading `heal-troubleshooting` (see `nano-config-safety`).
- **Gateway settings, env vars, restart-affecting toggles** -- main.
- **Harness upgrades, migrations, Docker ops** -- main (or sysadmin-as-worker when assigned, but the *decision* to run is main's).

### Cross-workspace state

- **Memory Space identity, access and settings** (`README.md`, project connections, `system/access.json` and sleep settings) -- main through the Memory Space management flow. The creating agent authors `README.md` when it creates the Space. Engram alone maintains `SUMMARY.md`, `RECALL.md`, `READ.md`, `WRITE.md`, `NOTES.md` and the taxonomy during sleep.
- **Edits to another agent's workspace** -- main.
- **`MEMORY.md` at the root** -- main.

Workers save new ordinary notes to a permitted Space's inbox and intact retained sources to its library through the `save_memory` route. They may make a small, clear correction to an existing durable memory file, but they do not curate the wider taxonomy. Recall for everyone is `context_search`.

### Delegation and routing

- **"Hand this off to the designer"** / **"have the coder do X"** -- routing belongs to coordinator inside a job, or main when users ask directly. Workers never sub-spawn another worker.
- **Specialist selection** -- main chooses which worker handles a request; workers don't reroute to each other.

## Workers do these -- main delegates them down

- Execute a specific domain task (code, research, write, design, sysadmin, test, review, etc.)
- Read and write inside their own workspace
- Use their domain skills
- Answer direct questions within their subject (no orchestration)
- Return deliverables to the session that spawned them (main or coordinator)
- Report completion / failure via `task_complete` / `task_fail`
- Save lessons via their memory skill -- including one-line updates to relevant SKILL.md files when they learn something (triggers inline in `nano-loop` step 3; how-to in `agent-memory`)

## Edge cases

- **User talks to a worker directly via the sidebar.** Workers still redirect orchestration asks -- do not do them just because the user is in your chat.
- **Worker needs another worker's output.** Tell the coordinator (or main, if no coordinator) -- do not spawn another session yourself.
- **Worker finds a bug / missing skill during a task.** Save a learning (skill update or engram entry) but do not install a new skill -- file it for main to review.
- **User asks main to do a domain task directly.** Main may delegate to a worker, or execute it inline if trivial (e.g. "read this file") -- main's judgement. The split is about *orchestration* vs *execution*, not "never do work".

## Why the boundary matters

Workers that dabble in orchestration produce half-finished agent state, inconsistent config, cross-session leaks, or broken security group assignments. Main and coordinator have the routing tree, skills lifecycle, and security-group context; workers don't. Respecting the split keeps state coherent and the debug trail short.
