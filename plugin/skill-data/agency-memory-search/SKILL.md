---
name: agency-memory-search
description: "Memory framework for Easy and the agency platform -- Search/Work/Save loop, seven routing patterns, per-agent memory styles (memory-main / memory-worker / memory-project / sandbox-remember), AGENTS.md priming slot, engram tiers, Fold, context_search, session index."
metadata:
  openclaw:
    emoji: "\U0001F9E0"
disable-model-invocation: true
---

# Memory framework

Every agent on the platform runs the same universal loop, with one of four memory styles that names concrete stores.

## The rule

**Save where the next turn's search will look.**

Memory is a routing problem. At save time, predict the recall cue -- what question would a future agent ask that should surface this lesson, and where does that question go? If no future search would hit the planned destination, fix the path (edit a skill, a flow, or a priming slot so the knowledge arrives automatically) or do not save.

## The loop

Every agent on every turn:

```
1. SEARCH  ->  2. WORK  ->  3. SAVE
```

Driven by three skills:

- **`nano-loop`** (force-loaded) -- the skeleton. Search first (`context_search`). Triggers for save. "Save first, ship second". When a trigger fires, load the next two skills.
- **`agent-memory`** (on-demand, loaded at save time) -- the universal routing rule + 7-pattern decision tree + inline vs big-batch.
- **The memory style skill** (on-demand, loaded at save time or when memory comes up) -- names this agent's concrete stores and allowances.

## Memory styles

Each agent has one style. The force-loaded role skill names which.

| Style | Default for | AGENTS.md budget | Writes | Notes |
|---|---|---|---|---|
| `memory-main` | main agent (Easy) | ~40 lines | all stores | Personal memory. Rich. Spawns Engram at session end. |
| `memory-worker` | workers (coder / writer / designer / researcher / sysadmin / etc.) | ~20 lines | own AGENTS.md, craft concepts, role skills | Craft-scoped. Techniques and tool quirks. Project facts get surfaced back to main/coord. |
| `memory-project` | coordinators | ~30 lines | shared project engram, `engram/guides/`, `memory.md ## Common Problems` | Project-shared. Guide files by work-type. |
| `sandbox-remember` | sandboxed (customer-facing) agents | read-only | `suggestion_record` only | Write-restricted. One-way channel to owner for review. |

The role skills that name each style:
- `nano-main-flow` (main) -> `memory-main`
- `nano-worker-responsibilities` (workers) -> `memory-worker`
- `job-coordinator` (coordinators) -> `memory-project`
- `sandbox-agent-core` (sandboxed) -> `sandbox-remember`

Per-agent override: `PromptConfig.skills.forceLoaded` can swap the role skill for a custom variant; the memory style is named there.

## The seven patterns

`agent-memory` runs this tree. First match wins.

| # | Pattern | Destination | Recall cue |
|---|---------|-------------|------------|
| 1 | **Priming slot** | Per-agent workspace `AGENTS.md` | Auto-loaded every turn |
| 2 | **Procedure edit** | Edit the matching `SKILL.md` or `.flow.md` | Next `context_search` that returns that skill |
| 3 | **Skill description** | Skill's description field (trigger-phrase tuning) | `skills_search` / skill catalogue |
| 4 | **Concept note** | `engram/concepts/<category>/<slug>.md` | `context_search` on the topic name |
| 5 | **Knowledge base bulk** | A corpus of markdown indexed by Fold (code docs, sales playbooks, support articles) | `context_search` / Fold `memory_search` |
| 6 | **Index / pointer** | `## Fold projects` table in `memory.md` or a `resources.md` | Session start / when agent reaches for a store |
| 7 | **Suggestion** (locked agents only) | `SUGGESTIONS.md` via `suggestion_record` | Owner reviews, applies one of 1-6 |

Episodic events (`engram/events/`) are auto-populated by `session_digest` during big-batch saves. Agents do not pick this destination manually.

Tool-description fixes collapse into skill edits -- we do not patch tool schemas directly; we update the skill that describes the tool.

## AGENTS.md priming slot

Per-agent workspace `AGENTS.md` is force-loaded every turn. Use for rules that must influence every turn:

- Operator preferences ("British English", "terse replies")
- Load-bearing behavioural constraints
- Escalation contacts

Budget varies by style (see table above). Every byte costs every turn for every response. Prune when adding. When a line stops being every-turn important, demote it to `engram/memory.md` Core.

**Not a mechanics file.** Memory mechanics live in the style skill. AGENTS.md holds rules only.

## engram/memory.md tiers

Not force-loaded. Read on demand when `context_search` points there, after compaction, or when you need project past you do not have.

| Tier | Cap | Purpose | Managed |
|------|-----|---------|---------|
| Core | ~20 | Load-bearing decisions | Engram Sleep + inline one-liners |
| Conscious | 16 | Active priorities | Engram Sleep |
| Subconscious | 16 | Background knowledge | Engram Sleep |
| Short-term | 16 | Recent session context (FIFO) | Engram Sleep |
| Archive | unlimited | Notable history that did not make Core | Engram Sleep |

## Engram sub-agent -- big-batch only

Engram is a CLI learning agent invoked via `sessions_spawn(agent: "general", ...)` with the template at `.claude/agents/engram.md`. **Scope is narrow**:

- "Remember everything" at session end
- "Sleep" for consolidation (nightly / periodic)
- Multi-topic digests the operator asked to process

Single-fact saves write inline. No sub-agent. The router skill chooses.

Spawn pattern:
```
digest = session_digest(sessionKey: "self")
sessions_spawn({
  task: "You are now the Engram learning agent. Read and follow ENGRAM.md, then process this session digest:\n\n<digest>",
  label: "Engram"
})
```

For Sleep: same pattern, task `"Sleep"`. Tier promotion / demotion, dead-link cleanup, concept health.

## Read side -- `context_search`

`context_search` is the single read entrypoint. Always first on every turn. Natural-language queries. Fans out in parallel to:

- Engram memory (concepts, events, memory.md tiers)
- FTS5 full-text search (jobs / tasks / sessions / messages / files / agents / skills)
- Live skill catalogue
- Live tool catalogue
- Flow matches
- Fold (semantic vector search over project code + docs)

**Do not call narrower read tools directly** (`memory_search`, `skills_search` etc.). `context_search` is the uniform front door. Narrower tools exist for follow-up when you already know the target.

Sandbox variant: `context_search` clamps to FTS5 workspace files only -- no Fold, no skills, no tools, no cross-workspace.

## Fold -- semantic search layer

Semantic indexing service over project repos. Backed by Qdrant vectors. The `## Fold projects` table in `engram/memory.md` lists slugs for this workspace.

Fold tools are covered by the `fold-search` child skill in `agency-system`. You usually reach Fold via `context_search` fan-out rather than directly.

## Search indexer -- FTS5 layer

Standalone service that indexes platform data into SQLite FTS5. Seven document types: sessions, jobs, tasks, workspaces, agents, skills, per-message content. Event-driven updates via domain events.

Accessed via `context_search`. Gateway RPC: `search.query` with `parseMeiliFilter` for backwards compatibility.

## Session index

SQLite metadata index for chat sessions. Token counts, message counts, pin state, last-used times. Populated by plugin hooks (`session_start`, `before_message_write`, `llm_output`). Used by the UI session list and by `session_digest`.

Gateway RPCs: `session_index.list`, `session_index.get`, `session_index.reindex`, `session_index.fork`, `session_index.deleteMessage`, `session_index.rewind`.

## Invariants

- `nano-loop` is force-loaded. `agent-memory` and the style skill are on-demand, loaded at save time.
- `context_search` is the only read entrypoint.
- `engram/memory.md` is not force-loaded. Tier caps are 16 (Conscious / Subconscious / Short-term) and ~20 (Core).
- Engram sub-agent spawns are big-batch only. Inline write is the default.
- Triggers for save live in `nano-loop` step 3. The list is canonical.
- Sandbox agents write only via `suggestion_record`. No self-modification.

## Key files and skills

- [`plugin/skills/nano-loop/SKILL.md`](../../skills/nano-loop/SKILL.md) -- the loop skeleton, force-loaded
- [`plugin/skills/agent-memory/SKILL.md`](../../skills/agent-memory/SKILL.md) -- the universal routing rule
- [`plugin/skills/memory-main/SKILL.md`](../../skills/memory-main/SKILL.md) -- main agent (Easy) style
- [`plugin/skills/memory-worker/SKILL.md`](../../skills/memory-worker/SKILL.md) -- worker style
- [`plugin/skills/memory-project/SKILL.md`](../../skills/memory-project/SKILL.md) -- coordinator style
- [`plugin/skills-agent/sandbox/sandbox-remember/SKILL.md`](../../skills-agent/sandbox/sandbox-remember/SKILL.md) -- sandboxed style
- [`.claude/agents/engram.md`](../../../.claude/agents/engram.md) -- Engram sub-agent template
- [`plugin/workspace-templates/main/ENGRAM.md`](../../workspace-templates/main/ENGRAM.md) -- main engram processing rules
- [`plugin/workspace-templates/worker/ENGRAM.md`](../../workspace-templates/worker/ENGRAM.md) -- worker craft engram
- [`plugin/workspace-templates/coordinator/ENGRAM.md`](../../workspace-templates/coordinator/ENGRAM.md) -- coordinator job engram
- [`engram/memory.md`](../../../engram/memory.md) -- this project's shared tiered memory
- [`planning/memory-framework/README.md`](../../../planning/memory-framework/README.md) -- design spec
