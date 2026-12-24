---
name: player-one-skills-prompts
description: "Skills (how agents acquire expertise), the learning loop (skills improve over time), and how the operator controls what an agent sees in its prompt via per-agent prompt config and update delivery."
metadata:
  player-one:
    emoji: "📜"
disable-model-invocation: true
---

# Skills, learning, and prompt control

Skills are how agents acquire domain expertise without hard-coding behaviour. The prompt-config system is how the operator shapes what an agent sees each turn. Together they're the main mechanism for specialising agents on this platform.

## What is a skill?

A short instructional document with a name, a description, and a markdown body. Agents load skills into their prompt when relevant. A skill teaches one thing: how to write in a particular voice, how to use a tool, how to handle a class of problem, how to author a Flowdown flow.

Skills have a frontmatter block that declares the name, a short description (used for search), and optional metadata (emoji, tier, tags).

## How an agent finds skills

Three ways a skill reaches an agent:

1. **Force-loaded:** the skill is always in the prompt for this role. Used for small, essential rules (the nano-skills) and for core routing skills.
2. **Hinted:** the skill name + description is in the prompt, so the agent knows it exists and can decide to read it. Used for commonly relevant skills such as `things-we-can-do` and `player-one-system`.
3. **Searched:** the skill is discovered via the `skills_search` tool (or the unified `context_search`). Used for long-tail / domain skills.

The default is to keep skills lean and searchable. Only promote a skill to hinted or force-loaded if it's genuinely always-useful for the role.

Per-session tool and skill loads are persisted on the session record itself, under `<state-dir>/agents/<agentId>/sessions/`. They survive runtime restart, fork naturally with the session, and do not leak to other sessions. Each turn rebuilds the prompt from `role defaults + session.loadedTools/loadedSkills`.

## Tiers

Skills are split by tier:

- **Core** — always in the prompt as a short stub (name + description). About 50-100 tokens each.
- **Deferred** — zero cost until searched. The vast majority of skills.

Child skills (sub-skills of a router like `player-one-system` or `google-workspace`) sit under their parent's data directory and aren't discovered by the scanner — the parent router dispatches to them.

## Skill precedence

When multiple sources supply the same skill name, higher priority wins:

1. **Active-project skills** (owned by the project this work runs in, then by its parent projects, nearest first)
2. **Workspace skills** (inside the current workspace's `skills/`)
3. **Agent skills** (the agent's own `skills/`)
4. **Managed skills** (shipped with the platform)
5. **Built-in harness skills**

This lets a project define its own way of working while lower scopes remain reusable elsewhere.

## The learning loop

Skills aren't static. The platform is designed so agents improve their skills from experience.

- `skill-learning` — the authoring guide for improving skills. Force-loaded for main.
- `skill-builder` — used when the agent needs to create a new skill from scratch.
- `save_memory` / the memory framework — captures surprising-and-reusable learnings. If a learning applies broadly, the learning is promoted into a skill edit rather than a memory entry.

In practice: a user teaches you a non-obvious rule, you try it, it works, you update the skill that governs that area so future sessions already know. Tool-description issues roll into skill edits — don't patch tool schemas from agent code.

## Per-agent prompt configuration

Every agent has a `prompt-config.json` in its workspace root. The operator edits it through the **Prompt** tab in the agent's settings. It controls:

- **Base prompt mode** — `custom`, where the runtime builds the system prompt and optional custom text replaces most of its sections, or `none`, which suppresses it.
- **Bootstrap files** — toggle which standard files (AGENTS.md, ROLE.md, ENGRAM.md, etc.) are injected; add custom files.
- **Plugin injection** — toggle job context, update delivery, skill preloading, custom prepend / append text.
- **Force-loaded and hinted skill lists** — override the role defaults for this agent.

Changing `prompt-config.json` takes effect on the next turn. Operators use this to make an agent narrower (strip everything except its job), broader (add skills), or fully bespoke (custom system prompt).

## Bootstrap files

Files at the root of an agent's workspace that get injected into the system prompt:

- **AGENTS.md** — agent instructions, the first thing the model reads.
- **ROLE.md** — who this agent is (replaces legacy SOUL.md / IDENTITY.md / TOOLS.md).
- **HEARTBEAT.md** — long-lived background notes.
- **ENGRAM.md / memory.md** — memory index.
- **BOOTSTRAP.md** — one-off initialisation content, only injected for new workspaces.

Sub-agent sessions spawned by a coordinator see a **minimal** set (AGENTS.md, ROLE.md) so their context stays focused.

What an agent knows about the operator is not a workspace file: it is the notes on the operator's own contact card, given to every non-sandboxed agent after ROLE.md under `About the operator` (`operator-notes`).

## Update delivery

One-time messages that ship to agents on their next session start. Useful for:

- Announcing a new feature to every agent
- Correcting a behaviour cluster-wide without a redeploy
- Emergency notices (those fire first)

There are two scopes: **system** updates go to the main agent only; **agent** updates go to every agent. Each update fires exactly once per agent and is tracked so it survives restarts. After delivery, the update file is archived.

## Structure of a custom skill

When you author a skill:

```
skills/my-skill/
  SKILL.md              # required — frontmatter + body
  references/           # optional — big reference material
    syntax.md
    examples.md
  scripts/              # optional — helper scripts you document
    run-check.mjs
```

Keep SKILL.md short. Push long material into `references/` and link from the body. The agent only reads the body until it explicitly follows a link.

Frontmatter rules:

- `name` must match the directory name.
- `description` is used for search — write it to be specific, not vague.
- `disable-model-invocation: true` keeps the skill out of the model's tool list (skills aren't tools).

## Creative compositions

- **Persona skill.** Pair an agent with a `voice-of-X` skill to anchor its writing style. Combine with the writer role.
- **Project-specific skill pack.** Drop a skill into a workspace's `skills/` directory. The agent loads it when working there, forgets it elsewhere.
- **Custom agent + custom skill bundle.** Forge a new agent, point its `preloadSkills` at a set of skills that form its operating manual. The agent shows up knowing its job.
- **Update-driven rollout.** Write a `runtime/assets/updates/agent/<date>-foo.md` style announcement so every agent sees the new rule on their next turn. No redeploy.

## Related skills

- `skill-builder` — create new skills from scratch
- `skill-learning` — when and how to improve existing skills
- `things-we-can-do` — discover which skills to reach for
- `player-one-agents` — forge an agent and attach skills to it
- `player-one-memory-search` — memory framework (skills vs. memory)
