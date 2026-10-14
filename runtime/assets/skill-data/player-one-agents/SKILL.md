---
name: player-one-agents
description: "Player One's agents: which trusted internal agents ship out of the box, how to forge new workers or standalone sandboxed agents, how tool profiles and sandboxing work, and how cron jobs keep agents on schedule."
metadata:
  player-one:
    emoji: "🤖"
disable-model-invocation: true
---

# Agents

Player One runs named agents. Trusted internal agents can form teams and work through the coordinator. Sandboxed customer-facing agents are standalone and receive users through their own chats or connected channels. Each agent has a role, a workspace and a deliberately bounded tool surface.

## The default team

This table is the shipped default for trusted internal agents. Operators can define their own live internal team structure, with an org chart, rosters, managers and sub-teams, as a shared `team-skill` maintained via the `team-management` skill. When a `team-skill` exists, **it** is the authoritative internal roster; sandboxed agents never join it.

| Agent | Role | Good at |
|-------|------|---------|
| **Main assistant** (`main`, default name Player One) | Main agent | The everything agent. First point of contact, with full access and platform administration. |
| **General worker** (`general`) | Worker | Generalist for routine side work and delegated tasks, with web tools. |
| **Coordinator** | Planner | Plans jobs, delegates, does NOT execute. |
| **Debugger** | Worker, on demand | Provisioned when first needed. Diagnoses stuck work or broken agents. |
| **Engram** | System | Memory maintenance during sleep. Not addressable for ordinary work. |
| **Flowdown compiler** | System | Compiles accepted flows. Not addressable for ordinary work. |
| **Passthrough** | Utility | No identity, no prompts, used as a raw LLM relay for credential testing. |

Specialists (a coder, researcher, designer, writer, sysadmin and the rest) are NOT provisioned by default. They are forged from the template gallery (77 packs), each arriving with its own name, strengths, workspace and Memory Space. Refer to agents by role unless the operator has named them.

## Agent roles

- **main** — the front-door agent. Full access, first responder, can do anything the platform supports.
- **worker** — does the actual work on a task and can create a background job from an operator-facing chat. Appears in the coordinator's agent list.
- **coordinator** — plans and delegates. Never executes. Can see orchestration tools + messaging; cannot read or write files directly.
- **passthrough** — stripped down to nothing. Used for credential checks.

## Forge (creating new agents)

New agents can be created at runtime with the `agent_create` tool (the Agent Forge). A forged agent gets:

- An ID, name, avatar, and strengths text
- A fresh workspace bootstrapped from a worker template
- A tool policy: a profile for core tools, `alsoAllow` for plugin tools, a deny list (see Sandboxing)
- A security group for shared credentials
- For an internal worker, an entry in the agent list the coordinator can delegate to. A sandboxed agent stays outside delegation and team chat.

Main and the coordinator can forge agents. Use this when the user asks for a focused assistant ("make me a customer-support agent that knows our refund policy", "spin up a daily briefing agent") rather than stretching an existing agent outside its strengths. Customer-facing agents follow the standalone sandbox path; internal specialists follow the worker path.

The new agent and its workspace are created in the current chat's project, and neither `agent_forge` nor `agent_create` takes a parameter to place them elsewhere. To create one in another project, move the chat with `project_current` first.

## Tool profiles (what an agent can touch)

Every agent starts from a base profile and gets additional tools added on top:

| Profile | Scope |
|---------|-------|
| **Full** | All tools. Used by main only. |
| **Coding** | File / shell / memory / session tools. Used by workers. |
| **Messaging** | Just sessions + messages. Used by coordinator. |
| **Minimal** | Status-check only. Used by passthrough. |

Profiles are additive. A worker gets `coding` plus task tools, communication tools, the caller-side job lifecycle, workspace-use tools and search. A coordinator gets `messaging` plus orchestration and delegation. Main gets everything.

## Sandboxing

Tool access is one stored policy per agent, read by the plugin's allowlist reader. The model, as the code implements it:

1. **Profile** grants core tools only (read, write, exec and the other built-ins). It grants no plugin tools, so `coding` on its own gives no `oc_*`, no `teammate`, no `operator_notify`.
2. **`alsoAllow`** adds named tools on top of the profile. This is the "allow list" operators see in the UI.
3. **`allow`** is exclusive: it replaces the surface with exactly the names listed. Use it for a public or support agent.
4. **Deny list** removes tools the profile or lists granted, except the runtime floor: every ordinary agent keeps `tools_load`, `operator_notify`, and `teammate` (unless an exclusive `allow` leaves it out). Only `deny: ["*"]` makes an agent toolless.
4. **Vault scope and grants** control credentials. Ordinary agents may search
   permitted names and descriptions for their current project and globally
   shared items. Durable agent/project assignment is approved once, then use
   binds automatically. Sandboxed and passthrough agents have no vault surface.
   Agents never share or read a legacy credential document.

When forging a sandboxed agent, its exclusive jail allow-list, isolated workspace and owner-authored `sandbox_*` tools define the boundary. Do not put it in a team, job or coordinator delegation path. Load `agent-sandboxed-explain` for the plain-language capability model and `agent-sandboxed` for the design and maintenance rules.

## Agent capability matching

When the coordinator delegates a task, it matches the task to a trusted internal agent based on the agent's **strengths** text (written in their profile). Positive matching only; there are no anti-patterns. Sandboxed agents are never candidates. If you want an internal agent to be chosen for a kind of work, say so in its strengths.

## Agent memory

**New agents get a Memory Space as part of the create flow.** Right after `agent_create` succeeds, the Forge directive confirms that the agent should retain durable context, then calls `memory_system_create` with `owner_agent: "<agentId>"`. This first in-workspace Memory becomes canonical and follows only that owner across projects, without a materialised project link. If the operator wants the agent stateless, they can say "skip memory". Check `fold_indexing`; a failed verification means recall needs `memory_system_attach_fold` repair.

The role determines what agents save, not the starting folder tree. Every new Memory Space begins with the same neutral `memory/inbox/`, `memory/library/` and `system/` skeleton. Its provisional `WRITE.md` says `new engram space, not slept yet`. Ordinary notes go to the inbox; retained source files go to the library. Engram uses the first eligible sleep to derive a useful role-aware structure from real material, keeps that taxonomy internal, and refines READ's use cues and WRITE's intake guidance. Forge must not choose a `memory-style-*` skill, categories or a fake map in advance.

For sandboxed/customer-facing agents, the Memory audience is public and hydration must contain only customer-safe knowledge. Bot observations continue through the sandbox suggestion mechanism; creation does not add a `suggestions/` folder to the Memory Space.

An agent's primary memory system lives **inside the agent's own workspace** at `<agent-ws>/memory/` (Fold-indexed content at `<agent-ws>/memory/memory/`) — that's where the three core agents (main, coordinator, general) get their defaults provisioned on first boot, and where a forged agent's first memory lands. Non-agent and extra systems go to the shared, pinned **"Memory systems"** workspace, under `memories/<slug>`. Legacy standalone workspaces from the old layout (e.g. `~/.1p/workspaces/coordinator-mem/`) persist only until migrated — the registry is path-based, so old and new homes coexist. Engram (legacy v0.2.2 in-place upgrade) is the special case — it lives inside the main workspace at `<main-ws>/engram/` and stays where it is.

### Where to find an agent's memory

- **Memories page in the UI** (`/manage/memories`) — list every registered Memory Space with audience, purpose, sleep state, inbox depth and global status. Project Knowledge manages shared project connections; the legacy Access editor maintains existing ACL rows.
- **`memory_system_list` tool** — same data, from a chat. Returns every registered system in one call.
- **`memory_system_get` tool** — full detail for one slug: README, READ, WRITE, access.json, settings, inbox count, sleep state.
- **On disk** — `<root>/README.md` (identity and purpose), `<root>/SUMMARY.md` (short agent-search description), `<root>/RECALL.md` (Engram's compact quick index), `<root>/READ.md` (what belongs here and when to use it), `<root>/WRITE.md` (intake paths and note guidance), `<root>/system/` (operator config; never indexed) and `<root>/memory/` (Fold-indexed). A fresh space contains only `memory/inbox/` and `memory/library/`; any later taxonomy is owned internally by Engram rather than exposed through READ/WRITE.

### How sleep works

A runtime coordinator scans registered Memory Spaces every minute by default. When an enabled space reaches its file or time threshold, or has fresh organise-once work, it queues the reserved **`engram` agent** to consolidate that one target. Starts for the same space stay at least one hour apart. The default instance cap is two concurrent runs; extra work waits in the durable queue.

Engram is a system-level agent, visible only in the Default Project and not directly addressable for ordinary work. Its model is selected through Model Routing. Active runs have no fixed time limit: the runtime requests a structured health checkpoint every ten minutes and allows five minutes for the reply.

Authoritative sleep settings and history live in the runtime database. A legacy `<root>/system/settings.json` may remain as a rollback mirror:

```json
{ "sleep": { "threshold_files": 15, "threshold_minutes": 2880, "enabled": true } }
```

Tune via the Memories UI Sleep tab or the `memory_system_settings_set` tool. Leave Sleep enabled unless the operator deliberately wants no background consolidation or cleanup for that Space.

### Inspecting an agent

**`oc_agents_list`** is the authoritative roster. Called plain it returns the agents you can dispatch to in the current Project, each with `id`, `name`, `role`, `domain`, `sandbox` and a one-line `description`.

- Every entry carries `dispatchable`. When it is `false` the agent exists but cannot be started as a teammate or given job work, and `notDispatchableReason` explains why — the `passthrough` relay (no tools, skills or memory), `engram` (reserved for memory maintenance), sandboxed customer-facing agents, and agents shared from another installation, which take no job work and cannot be started as a helper here. One of those can still be consulted: a person chats with it directly, and an agent messages it with `teammate` by `agentId` (`delegate` says how).
- `oc_agents_list({ agentId: "<id>" })` narrows to one agent.
- `oc_agents_list({ detail: true })` adds capabilities, anti-patterns, search keywords, full strengths, workspace path, model and skills.
- `oc_agents_list({ agentId: "<id>", tools: true })` returns that agent's resolved tool policy. Ask for it one agent at a time: an allow list runs to hundreds of entries, so requesting it across the roster dwarfs everything else in the response.
- `oc_agents_list({ all: true })` — main only — lists every agent on the instance, including those outside this Project.

It does not return ROLE.md or AGENTS.md bodies. Read those from the agent's `workspace` path (in `detail`) with the ordinary workspace tools when you actually need the personality text.

## Cron jobs (scheduled agent nudges)

Cron jobs fire an agent on a schedule, an interval, or as a one-shot. Two execution modes:

- **Isolated session** — creates a new session for the job. Right for output-producing tasks ("generate the nightly report").
- **Main session injection** — pushes a message into the main agent's live session. Right for nudges and state updates ("remind me to check the deploy").

Payload can be an agent message or a system event. Common presets: morning briefing, health check, reminder, nightly report, weekly digest.

Delivery options:
- `none` — the agent runs and leaves output in its workspace / chat
- `announce` — output is posted to a configured channel (Telegram, Slack, email) — requires `delivery.channel` when multiple channels exist
- `webhook` — output is POSTed to an external URL

Full cron rules, schedule syntax, and guardrails live in the `cron-scheduling` skill. The Cron Jobs page in the UI is the operator surface for creating and managing them.

## Things you can do creatively

- **Persona-driven workflows.** Route writing through the writer, review through the researcher, visual polish through the designer, once they are forged. Each agent builds memory about what the user tends to prefer.
- **Focused sub-agents.** Forge a *GitHub triage* agent whose profile only includes `github` tools + a triage skill. Point the coordinator at it for the relevant work.
- **Isolated customer assistants.** Forge a standalone sandboxed agent with owner-written knowledge, a customer channel and only the narrow `sandbox_*` actions it needs. Never route coordinator work to it.
- **Scheduled nudges.** Use a cron job with main-session injection to have the main agent remind itself to check long-running jobs.
- **Operator-only coordination.** Keep the coordinator scoped to messaging + orchestration so it can never accidentally run a file write itself.

## Related skills

- `team-management` — operator-defined teams: the shared `team-skill` org chart, sub-team pages, rosters, and each agent's AGENTS.md membership block
- `player-one-workspaces` — how the workspace an agent is provisioned into works
- `player-one-orchestration` — how the coordinator uses the team to run jobs
- `player-one-skills-prompts` — how to add new skills to an agent
- `player-one-memory-search` — the full memory model (memory systems, save_memory, context_search, engram, sleep)
- `memory-system` — the create router for new memory systems (loaded after agent_create per `agent-memory-setup`)
- `agent-sandboxed-explain`: plain-language sandbox capabilities and boundaries
- `agent-sandboxed` / `nano-agent-security` — sandboxing ruleset
- `cron-scheduling` — cron expression rules and delivery guardrails
