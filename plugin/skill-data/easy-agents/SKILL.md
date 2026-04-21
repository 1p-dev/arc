---
name: agency-agents
description: "Agent types, roles, built-in profiles, tool access control, Agent Forge (creating new agents), and cron jobs."
metadata:
  openclaw:
    emoji: "🤖"
disable-model-invocation: true
---

# Agents

The platform ships with 10 built-in agent profiles. New agents can be created at runtime via the Agent Forge (the `agent_create` tool). Each agent has a role, tool profile, workspace, and optional model override.

## Built-in agents

| Agent ID | Name | Role | Domain | Preloaded skills |
|----------|------|------|--------|-----------------|
| `main` | Agency | worker | general | (none) |
| `coder` | Jake - Coder | worker | code | job-worker-code |
| `researcher` | Iris - Researcher | worker | research | job-worker-research, fact-checker, jina-reader, web-tools |
| `designer` | Zoe - Designer | worker | creative | job-worker-creative, frontend-design, laws-of-ux |
| `writer` | Mia - Writer | worker | writing | job-worker-writing, british-writing-style |
| `sysadmin` | Rex - Sysadmin | worker | sysadmin | job-worker-sysadmin, toolbox |
| `general` | Sam - General | worker | general | web-tools |
| `debugger` | Debugger | worker | debugging | job-debugger |
| `coordinator` | Coordinator | coordinator | orchestration | work-router |
| `passthrough` | Passthrough | passthrough | utility | (none) |

Profiles are defined in `plugin/src/agent-registry.ts`. Runtime-created agents are stored in a separate Map and persisted to `~/.openclaw/agents/<id>/profile.json`.

## Agent roles

- **worker**: executes tasks. Appears in the coordinator's agent selection block. Gets `coding` tool profile + plugin tools.
- **coordinator**: plans and delegates work. Gets `messaging` tool profile + orchestration tools. Does NOT execute tasks.
- **passthrough**: no system prompt, no tools, no identity. Used for credential testing and as an LLM relay endpoint.
- **main**: special worker with full tool access (no profile restriction). First point of contact for all conversations.

## Tool profiles and access control

Tool access is controlled via profiles, allow-lists, and deny-lists. Defined in `plugin/src/agent-provision.ts`.

### OpenClaw built-in profiles

| Profile | Tools | Token cost |
|---------|-------|------------|
| `full` | all (~60) | ~24k tokens |
| `coding` | file, shell, memory, sessions (~16) | ~6k tokens |
| `messaging` | sessions + message (~5) | minimal |
| `minimal` | oc_session_status only (~1) | minimal |

### Role compositions

| Role | Profile | Additional tools |
|------|---------|-----------------|
| **main** | (none -- full access) | all tools |
| **coordinator** | `messaging` | + ORCHESTRATION + WORKER_TASK + COMMUNICATION + WORKSPACE_USE + WORKSPACE_MANAGE + SEARCH (~47 tools) |
| **workers** | `coding` | + WORKER_TASK + COMMUNICATION + WORKSPACE_USE + SEARCH (~42 tools) |
| **passthrough** | deny all | no tools |

### Plugin tool groups

| Group | Tools |
|-------|-------|
| `TOOLS_COMMUNICATION` | teammate_message, broadcast, inbox |
| `TOOLS_WORKSPACE_USE` | workspace_list_files, read_file, write_file, search, show |
| `TOOLS_WORKSPACE_MANAGE` | workspace_create, delete, get, list, update |
| `TOOLS_SEARCH` | fold_search, fold_memories, search_query |
| `TOOLS_WORKER_TASK` | task_add, claim, complete, fail, submit_plan, log, attach, link_session, retry, session_digest |
| `TOOLS_ORCHESTRATION` | job_create, list, status, workspace_repair, run, run_create, start, complete, task_approve_plan, reject_plan, debug tools |
| `TOOLS_MANAGEMENT` | fold_status, stats, attach, detach, reindex, search_index_status, reindex |
| `TOOLS_PROVISIONING` | agent_create, avatar_set, site_admin |

### alsoAllow gotcha

The `coding` profile uses an allowlist. Plugin-registered tools are NOT in that allowlist. Workers need `alsoAllow: ["group:plugins", "web_search", "web_fetch", "browser", "oc_message", "oc_agents_list"]` to access plugin tools. Without this, agents lose all job management tools.

### Deny lists

- `MANAGEMENT_TOOLS`: fold/search management tools denied for all non-main agents
- `COORDINATOR_DENIED_TOOLS`: file/shell/provisioning + management tools denied for coordinators
- A sweep in `ensureCoreAgents` catches dynamically-created agents missing deny lists

## Agent Forge (creating new agents)

The `agent_create` tool creates new agents at runtime. Steps:

1. Creates agent entry in `openclaw.json`
2. Creates workspace at `~/.openclaw/workspaces/<agentId>/`
3. Writes bootstrap files from `plugin/workspace-templates/worker/` (seed-once model via `writeIfMissing`)
4. Sets tool profile + alsoAllow + deny lists
5. Assigns to default security group
6. Registers the agent workspace as a named workspace
7. Hydrates agent profile into `profile.json`

New agents appear in the UI immediately. The main agent or coordinator can create agents.

## Security groups

Shared credential scopes. Each agent belongs to one group; agents in the same group share `CREDENTIALS.md` via symlink.

- DB tables: `security_groups`, `agent_security_groups`
- Secure directory: `~/.openclaw/secure/<group-name>/CREDENTIALS.md`
- Each agent workspace gets a symlink: `<workspace>/CREDENTIALS.md` -> secure group file
- "default" group always exists. Passthrough and messaging-profile agents are excluded.
- Symlink reconciliation self-heals on every gateway startup.

## Agent capability matching

Strengths-only routing for task delegation. Each agent's `profile.json` contains strengths text. The coordinator reads profiles via `buildAgentSelectionBlock()` which shows `[model: x]` tag for agents with per-agent model overrides.

Profiles are:
- Hydrated from `BUILTIN_PROFILES` on startup
- Written to `~/.openclaw/agents/<id>/profile.json`
- Gated by `profilesReady` promise (prevents RPC race conditions)

## Cron jobs

Scheduled tasks that run on a cron expression, interval, or one-shot basis. For full delivery rules, validation guardrails, and common pitfalls, read the **cron-scheduling** skill (`~/.openclaw/skills/cron-scheduling/SKILL.md`).

### Execution modes

- **Isolated session**: creates a new session for the job (for output-producing tasks)
- **Main session injection**: injects into the main agent's session (for nudges/state updates)

### Payload types

- **Agent message**: sent as a user message to the target agent
- **System event**: sent as a system event (only for main session injection)

### Configuration

- Schedule: cron expression, fixed interval, or one-shot datetime
- Agent: optional specific agent, or defaults to the default agent
- Presets: morning briefing, health check, reminder, nightly report, weekly digest
- **Delivery**: `none`, `announce` (to a channel), or `webhook`. `announce` requires explicit `delivery.channel` when multiple outbound channels are configured.

### UI

`ui/src/components/cron/CronJobForm.tsx` -- full CRUD form with schedule builder, agent selector, payload config. Accessible from the Cron Jobs page.

## Key files

- `plugin/src/agent-registry.ts` -- built-in profiles, runtime profile store
- `plugin/src/agent-provision.ts` -- tool profiles, security groups, workspace bootstrap
- `plugin/src/tools/agent-create.ts` -- Agent Forge implementation
- `plugin/src/security-groups.ts` -- credential scope management
- `ui/src/components/cron/CronJobForm.tsx` -- cron job UI
- `ui/src/components/cron/cron-utils.ts` -- scheduling utilities and presets
