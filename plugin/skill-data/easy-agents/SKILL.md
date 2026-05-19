---
name: easy-agents
description: "The team: which agents ship out of the box, how to forge new ones, how tool profiles and sandboxing work, and how cron jobs keep agents on schedule."
metadata:
  openclaw:
    emoji: "🤖"
disable-model-invocation: true
---

# Agents

Easy runs a team of named agents. The operator chats with any of them. Each agent has a role, a personality, a workspace, a set of strengths, and a tool profile that controls what they can and cannot do.

## The default team

| Agent | Role | Good at |
|-------|------|---------|
| **Agency** (`main`) | Main agent | The everything agent. First point of contact. Full tool access. Spawns jobs, builds things, delegates. |
| **Jake** (`coder`) | Worker | Writing, reading, refactoring code. Running shells. |
| **Iris** (`researcher`) | Worker | Fact-checking, web research, reading long material. |
| **Zoe** (`designer`) | Worker | Visual / UX design, frontend design, layout. |
| **Mia** (`writer`) | Worker | Long-form writing, British style, editing. |
| **Rex** (`sysadmin`) | Worker | System administration, toolbox work, infra. |
| **Sam** (`general`) | Worker | Generalist fallback with web tools. |
| **Debugger** | Worker | Diagnosing stuck work or broken agents. |
| **Coordinator** | Planner | Plans jobs, delegates, does NOT execute. |
| **Passthrough** | Utility | No identity, no prompts, used as a raw LLM relay for credential testing. |

## Agent roles

- **main** — the front-door agent. Full access, first responder, can do anything the platform supports.
- **worker** — does the actual work on a task. Appears in the coordinator's agent list.
- **coordinator** — plans and delegates. Never executes. Can see orchestration tools + messaging; cannot read or write files directly.
- **passthrough** — stripped down to nothing. Used for credential checks.

## Forge (creating new agents)

New agents can be created at runtime with the `agent_create` tool (the Agent Forge). A forged agent gets:

- An ID, name, avatar, and strengths text
- A fresh workspace bootstrapped from a worker template
- A tool profile + allow list + deny list
- A security group for shared credentials
- An entry in the agent list the coordinator can delegate to

Main and the coordinator can forge agents. Use this when the user asks for a focused assistant ("make me a customer-support agent that knows our refund policy", "spin up a daily briefing agent") rather than stretching an existing agent outside its strengths.

## Tool profiles (what an agent can touch)

Every agent starts from a base profile and gets additional tools added on top:

| Profile | Scope |
|---------|-------|
| **Full** | All tools. Used by main only. |
| **Coding** | File / shell / memory / session tools. Used by workers. |
| **Messaging** | Just sessions + messages. Used by coordinator. |
| **Minimal** | Status-check only. Used by passthrough. |

Profiles are additive. A worker gets `coding` plus task tools, communication tools, workspace-use tools, and search. A coordinator gets `messaging` plus orchestration + delegation. Main gets everything.

## Sandboxing

Tool access is enforced at the profile level, plus deny lists for sensitive tools. The model:

1. **Profile** limits what the agent starts with.
2. **Allow list** adds specific extra tools the profile doesn't include.
3. **Deny list** removes tools even if the profile or allow list grants them.
4. **Security group** scopes credentials — agents in the same group share a `CREDENTIALS.md`; agents in different groups cannot see each other's secrets.

When forging a sandboxed agent (e.g. a customer-facing assistant that must not see billing secrets), put them in their own security group, deny the tools they shouldn't have, and keep their workspace isolated. Read `sandboxed-agent` and `agent-security` skills for the full ruleset.

## Agent capability matching

When the coordinator delegates a task, it matches the task to an agent based on the agent's **strengths** text (written in their profile). Positive matching only — there are no anti-patterns. If you want an agent to be chosen for a kind of work, say so in their strengths.

## Agent memory

**New agents ship without a memory system.** This is the default. The agent has no engram folder, no registered memory in the Memories page, no Fold project attached for personal memory. Many agents (one-shot helpers, simple proxies, ephemeral tools) don't need persistent memory — and even when they do, the right shape varies enough that an auto-created engram would more often be clutter than help.

When you want memory for a specific agent, ask main: "set up memory for `<agentId>`", "give it a knowledge base", "let it remember things". Main loads `memory-system` and walks you through a plain-English create flow. Sensible defaults by agent kind:

- **Worker** (coder / writer / researcher / sysadmin / general) — `memory-style-coding-agent` for code-focused roles, `memory-style-agent-history` for general workers. Engram-shaped: fast inbox capture + concept files + dated events.
- **Coordinator** — `memory-style-agent-history`. Project decisions, worker observations, common problems.
- **Sandboxed / customer-facing** — `memory-style-support-kb`. Public knowledge base the bot READS to answer customers; bot observations go to a separate `suggestions/` folder for operator review, never into the indexed memory itself.
- **Personal / single-human** — `memory-style-personal-notebook`.

Each memory system lives in its own Easy workspace under `~/.openclaw/workspaces/mem-<slug>/`. Engram (the operator's instance-wide memory) is the special case — it lives inside the main Easy workspace at `<easy-repo>/engram/` and was upgraded in place by v0.2.2 to gain the four contract files.

### Where to find an agent's memory

- **Memories page in the UI** (`/manage/memories`) — list every registered memory system with its audience, purpose, sleep state, and inbox depth. Click into one to read its README / READ / WRITE files, edit access (r/w/p per agent), trigger sleep, or tune sleep thresholds.
- **`memory_system_list` tool** — same data, from a chat. Returns every registered system in one call.
- **`memory_system_get` tool** — full detail for one slug: README, READ, WRITE, access.json, settings, inbox count, sleep state.
- **On disk** — `<root>/README.md` (pitch), `<root>/READ.md` (consumer rules), `<root>/WRITE.md` (writer rules), `<root>/access.json` (per-agent r/w/p ACL), `<root>/inbox/` (pending entries, outside Fold), `<root>/memory/` (Fold-indexed content), `<root>/system/` (operator internals + settings.json).

### How sleep works

A 1-minute scheduler on the gateway watches every registered memory system. When a system's inbox grows past `threshold_files` OR `threshold_minutes` have elapsed since last sleep (whichever first), it spawns the **`engram` agent** to consolidate that system's inbox into structured concepts. Only one sleep runs at a time across the instance.

The engram agent is system-level (alongside passthrough and flowdown-compiler). It's spawned automatically; you don't address it directly. Settings live at `<root>/system/settings.json`:

```json
{ "sleep": { "threshold_files": 10, "threshold_minutes": 60, "enabled": true } }
```

Tune via the Memories UI Sleep tab or the `memory_system_settings_set` tool. Disable entirely (`enabled: false`) for systems that don't need an inbox loop — document archives, hand-edited team wikis, drop-only catalogues.

### Inspecting an agent

To see everything about a specific agent — role, title, sandbox status, identity, model, preload skills, ROLE.md body — call **`agent_inspect`** with the agent's id. Pass no id to get a one-line summary of every agent on the instance.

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

- **Persona-driven workflows.** Route writing through Mia, review through Iris, visual polish through Zoe. Each agent builds memory about what the user tends to prefer.
- **Focused sub-agents.** Forge a *GitHub triage* agent whose profile only includes `github` tools + a triage skill. Point the coordinator at it for the relevant work.
- **Isolated customer assistants.** Put a customer-facing agent in its own security group with a tight deny list. Safe to hand a link to a user.
- **Scheduled nudges.** Use a cron job with main-session injection to have the main agent remind itself to check long-running jobs.
- **Operator-only coordination.** Keep the coordinator scoped to messaging + orchestration so it can never accidentally run a file write itself.

## Related skills

- `easy-workspaces` — how the workspace an agent is provisioned into works
- `easy-orchestration` — how the coordinator uses the team to run jobs
- `easy-skills-prompts` — how to add new skills to an agent
- `easy-memory-search` — the full memory model (memory systems, save_memory, context_search, engram, sleep)
- `memory-system` — the create router for new memory systems (loaded after agent_create per create-agent Step 5.5)
- `sandboxed-agent` / `agent-security` — sandboxing ruleset
- `cron-scheduling` — cron expression rules and delivery guardrails
