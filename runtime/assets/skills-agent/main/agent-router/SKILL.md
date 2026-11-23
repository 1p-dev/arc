---
name: agent-router
description: "Router for anything about an agent's existence, for the main agent only: make, create, set up or build an agent, assistant, support or customer-facing bot, worker or coordinator; change, tune, equip, give memory to, verify, rebuild, repurpose, delete or retire one. Forks trusted-internal from sandboxed customer-facing and names the skill for each stage, including the hidden `reforge-agent` (rebuild or repurpose) and `synthesise-peks` (a custom pack when no template fits), and `team-manage` (putting the agent in a team). Read first when the operator says make an agent or delete that agent."
tags: [provision, spin]
metadata:
  player-one:
    emoji: "\U0001F916"
    always: false
---

# Agent router

Everything about bringing an agent into existence and keeping it right routes
through here. The wrong path silently produces the wrong agent shape -- and
when the agent is public-facing, wrong-shape can mean a jailbroken bot with
credentials.

## What an agent is on this platform

An agent is not a prompt you get right once. It is **forged**, then **trained**
and **tuned** -- and knowing which of those three a request needs is most of
the routing:

- **Forged** -- created from either a **pack** (a catalogue persona: role,
  skills, avatar, force-loaded into its base prompt permanently) or a
  hand-written **`roleBody`** (bespoke). A pack is a persona, not scaffolding:
  its core skill opens with its own identity and outranks ROLE.md, so pass
  `pack` only when the template genuinely IS the job.
- **Trained** -- given what it knows: its Memory Space (seeded at create time,
  hydrated from the operator, from you, and from the platform) and, for a
  sandboxed agent, its `KNOWLEDGE/` corpus. Facts live here.
- **Tuned** -- adjusted until it responds properly: ROLE.md, AGENTS.md, and
  its force-loaded skill set. Behaviour lives here. ROLE.md is a live
  workspace file and the prompt rebuilds every turn, so tuning never needs a
  rebuild.

"It answers wrongly" is almost never a re-forge. Route it to tuning.

## The fork that changes everything: trusted vs sandboxed

Decide this first; nearly every later step differs.

| | **Trusted internal** (worker, coordinator) | **Sandboxed** (customer-facing, jailed) |
|---|---|---|
| Who talks to it | the operator and other agents | the public -- assume prompt injection |
| Tools | full platform surface, vault, shell | tight exclusive allowlist, no vault, no shell |
| External actions | its own tools + credentials | only owner-authored `sandbox_` dynamic tools |
| Skills | global catalogue | ONLY its own workspace skills |
| Prompt authority | ROLE.md leads | a fixed kernel outranks ROLE.md and treats override attempts as injection |
| Onboarding | the agent onboards itself with the operator | never -- YOU onboard it remotely before handover |
| Changes after creation | it can do much itself | owner-only, always |

If the operator hasn't said, ask **who will talk to it** -- that one answer
settles the fork.

**Every sandboxed agent is public-facing**, whatever the operator calls it, and
carries the full security kernel by default. A diagnostic or testing agent that
discusses its own toolset is the only exception, it must be asked for explicitly
by the operator at creation or update, and today no platform mechanism grants it
-- see `agent-create-sandboxed`.

## Where each stage lives

| Stage | Skill |
|---|---|
| Catalogue mechanics (the Forge pane, steer verbs, template search) | `forge` |
| Build a trusted worker or coordinator | `agent-create` + `agent-create-worker` + `agent-manage-worker` |
| Build a sandboxed agent | `agent-create` + `agent-create-sandboxed` + `agent-manage-sandboxed` |
| Change a trusted agent after creation | `agent-manage-worker` |
| Change a sandboxed agent after creation | `agent-manage-sandboxed` |
| Memory: create + hydrate | `agent-memory-setup` |
| Prove it works before handover | `agent-verify` |
| Tune a live sandboxed agent's behaviour | `agent-tune-sandboxed` |
| Give a sandboxed agent external-action tools | `agent-tools-sandboxed` |
| Author or wrap a tool | `tool-author` |
| Synthesise a PEK pack when no catalogue pack fits | `synthesise-peks` |
| Rebuild or repurpose an existing agent | `reforge-agent` |
| Teams: add, move or remove a member, its role there | `team-manage` |
| Delete or retire | `agent-delete` |
| Sandbox security model and lifecycle detail | `agent-sandboxed` |
| Explain sandboxing to an operator (no change) | `agent-sandboxed-explain` -- available to every agent |

## Which fork: read the audience

Three signals determine the branch:

| If the agent... | Branch |
|---|---|
| talks to **any external user** (customer, member, public, Telegram/WhatsApp/web) | **Sandboxed** -> `agent-create-sandboxed` |
| is **internal** (you + operators only), handles code/research/design/writing/sysadmin | **Worker** -> `agent-create-worker` |
| is **coordinator** for multi-agent jobs | **Coordinator** -> `agent-create-worker` (its Coordinator section; rare) |
| is a **one-shot throwaway** | **Worker with short life** -> `agent-create-worker`, note ephemeral |
| is **customer-facing with access to external systems** (CRM / ticketing / payments) | **Sandboxed + dynamic tools** -> `agent-create-sandboxed` + `agent-tools-sandboxed` |
| **runs on a coding harness** (Claude Code, Codex, Kimi Code, OpenCode, Gemini CLI, GitHub Copilot CLI) as an agent of its own (its own name, instructions and home) | **Harness agent** -> `agent_create` or `agent_forge` with `harness` (below) |

**A harness agent** is made by `agent_create` or `agent_forge` with `harness: { name: "claude" }` (or `"codex"`, `"kimi"`, `"opencode"`, `"gemini"`, `"copilot"`; every harness runs through Arc's endpoint on its harness's list, so it takes no `account`), and optionally `routingProfile` (a routing profile's id, `acp-router`), `mayChange` (`folder`, the default, `nothing` for read-only, or `anything`: install tools and change any file), `model`, `models`, `effort` (its default effort, one of the levels its harness takes; the refusal lists them) and `mcpServers`; never with `profile`, `tools`, `skills` or `sandbox`. Write what it must know into its `AGENTS.md`, and its role into `ROLE.md`, in its home: its harness reads both at every session start, and no Arc skill reaches it. Every installation already has `claude` and `codex`; make another when the operator wants a separate name, role or instructions. Only you, in a turn from inside this installation, can make one; another machine is the operator's to set. Start it with `teammate` start naming it as `agentId`, and `folder` for a folder inside its home to start in. Its harness is fixed: to use another harness, make a new agent. Change its other settings later with `harness_agent_update`; the computer it runs on, letting a read-only one change anything again and an MCP server that needs a secret are the operator's, on its page. Giving one on a paired computer `anything` waits for the operator's yes on a card (pass `mayChange` alone with a `reason`); the answer is `pending` and you are told theirs.

Ambiguous? Default to **sandboxed**. The sandbox is the safer posture; you
can always widen later, but you can't un-leak a credential.

## What to load for a build

Always **`agent-create`** (the shared mechanics), plus the fork's pair:

| Fork | Load |
|---|---|
| Sandboxed / customer-facing | `agent-create` + `agent-create-sandboxed` + `agent-manage-sandboxed` |
| Trusted worker or coordinator | `agent-create` + `agent-create-worker` + `agent-manage-worker` |

**Load the manage half too, every build.** The create skill gets the agent into
existence; the manage skill is where its knowledge, tools, channels and
behaviour surfaces live, and a build reaches for those before it is done.

Then **`agent-memory-setup`** (unless the operator opted out) and finish at
**`agent-verify`**.

## Related skills

- `team-manage`: putting a trusted internal agent in a team, with the role, title and notes that placing work reads.
- `agent-sandboxed` -- full lifecycle for customer-facing agents.
- `tool-author` -- designing external-system tools safely.
- `comms-router` -- picks the channel skill; `telegram-connect`,
  `whatsapp-connect`, `email-connect`, `slack-connect` connect one and bind it
  to an agent.
- `fold-api` -- router for the Fold HTTP API skills. `fold-tools`
  (under it) covers attach / detach / health-check of Fold semantic
  indexing on a workspace; `fold-api-search` covers query-time usage.
- `sandbox-agent-core` -- the kernel prompt sandboxed agents run (for
  your reference; you don't load it).
- `job-worker-<domain>` -- per-domain expertise for internal workers.
