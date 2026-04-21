---
name: easy-memory-search
description: "How Easy remembers: the Search / Work / Save loop, the four memory styles per agent role, Engram tiers, Fold semantic search, the unified context_search, and how learning composes across sessions."
metadata:
  openclaw:
    emoji: "🧠"
disable-model-invocation: true
---

# Memory and search

Easy doesn't start each conversation from scratch. Every agent runs a learning loop — search first, work, save anything worth remembering — and the platform indexes memory across several stores so future agents can recall without effort.

## The loop

Every turn, every agent:

```
1. SEARCH  →  2. WORK  →  3. SAVE
```

Search is always `context_search` (more on that below). Work is whatever the task requires. Save is routed — the agent decides where a new lesson belongs so the next relevant search will find it.

The loop is enforced by three skills agents carry:

- **`nano-loop`** — force-loaded. The skeleton + the triggers for when to save.
- **`agent-memory`** — loaded on demand at save time. Holds the seven routing patterns.
- **A style skill** — memory-main / memory-worker / memory-project / sandbox-remember, depending on the agent's role.

## The save rule

**Save where the next turn's search will look.**

Memory is a routing problem, not a storage problem. At save time, predict the recall cue: what question would a future agent ask that should surface this lesson, and where does that question get answered? If the planned destination isn't in the recall path, fix the path (edit a skill, a flow, a priming slot) or don't save.

## The seven routing patterns

Four memory styles choose from the same seven destinations. First match wins.

| # | Pattern | Destination | Recall cue |
|---|---------|-------------|------------|
| 1 | **Priming slot** | Per-agent workspace `AGENTS.md` | Auto-loaded every turn |
| 2 | **Procedure edit** | Edit the skill or flow that governs the behaviour | Next `context_search` that returns that skill |
| 3 | **Skill description** | Tune the skill's description field | `skills_search` / skill catalogue |
| 4 | **Concept note** | Engram concept in `fold/engram/concepts/` (agent workspaces) or `engram/concepts/` (project repos / legacy) | `context_search` on the topic |
| 5 | **Knowledge-base bulk** | Corpus indexed by Fold (code, playbooks, support docs) | Semantic search via Fold |
| 6 | **Index / pointer** | Entry in `memory.md` or a resource index | Session start, or when the agent reaches for a store |
| 7 | **Suggestion** (sandboxed agents only) | `SUGGESTIONS.md` via `suggestion_record` | Owner reviews, applies one of 1–6 |

Episodic session digests (what happened this session) are auto-populated during big-batch saves, not picked manually.

## Memory styles (one per role)

| Style | Used by | Can write | Flavour |
|-------|---------|-----------|---------|
| **memory-main** | Main agent (Easy) | All stores | Personal. Rich. Spawns the learning agent at session end. |
| **memory-worker** | Coder, writer, designer, researcher, sysadmin, debugger | Own AGENTS.md, craft concepts, role skills | Craft-scoped. Techniques and tool quirks. Project facts surface back to main / coordinator. |
| **memory-project** | Coordinator | Shared project engram, guides, common problems | Project-shared. Guides by work-type. |
| **sandbox-remember** | Sandboxed (customer-facing) agents | Suggestions only | Write-restricted. One-way channel to the owner. |

Each role's force-loaded skill names its memory style. Operators can swap an agent's style via per-agent prompt config.

## AGENTS.md — the priming slot

Every agent has an `AGENTS.md` at the top of its workspace that gets injected into the prompt every turn. Use it for rules that MUST influence every turn:

- Operator preferences ("British English", "terse replies")
- Load-bearing behavioural constraints
- Escalation contacts

Budget varies by style (~20 lines for workers, ~40 for main). When a line stops earning its place, demote it to `fold/engram/memory.md` (or legacy `engram/memory.md` for pre-migration workspaces).

## Engram (tiered markdown memory)

A longer-term store that lives inside the workspace as markdown — committed to the repo, versioned, readable by humans. Not force-loaded; read on demand when `context_search` points there.

For agent workspaces (`kind === 'agent'`), engram lives at `<workspace>/fold/engram/` -- inside the indexed `fold/` subdirectory marked with the brain icon. For project repos (where the repo IS the workspace), engram lives at the repo root: `<repo>/engram/`. Pre-migration agent workspaces still use `<workspace>/engram/` until the v0.1.14 migration moves them.

| Tier | Cap | Purpose |
|------|-----|---------|
| Core | ~20 | Load-bearing decisions the agent must not re-derive |
| Conscious | 16 | Active priorities and current work |
| Subconscious | 16 | Background knowledge relevant to the area |
| Short-term | 16 | FIFO recent session context |
| Archive | unlimited | Notable history that didn't make Core |

Tier promotion and demotion is done periodically by a **Sleep** pass — either nightly or on demand. At the end of every session, the agent runs a **Remember everything** pass that digests the conversation into the inbox for later triage.

## Fold — semantic search

Fold is the semantic layer. It indexes workspace content (code, docs, notes) into vector embeddings so an agent can search by meaning rather than keywords. An agent asks "the place where we handle retries" and Fold finds it even when that exact phrase isn't in the file.

Workspaces attach to a Fold project from the workspace panel. The `🧠` (brain icon) on a workspace card means it has Fold attached and what's inside its `fold/` subdirectory is searchable across sessions. Agent workspaces are auto-attached to their `fold/` subdir at startup; named workspaces are operator-attached. Agents usually reach Fold through `context_search` rather than directly — the unified search tool fans out to Fold alongside other sources.

## Full-text search index

A second, simpler index built by the search service over platform data: sessions, jobs, tasks, workspaces, agents, skills, and per-message content. Keyword queries land here. Event-driven updates mean new work is searchable almost immediately.

Reachable via `context_search`. The UI's global search uses the same index.

## Session index

A metadata index of chat sessions — token counts, message counts, pins, last-used times. Drives the session list in the UI and lets agents quickly look up conversations by title or recency without replaying transcripts.

## `context_search` — the unified read entry point

`context_search` is the **only** read tool an agent should call first. It fans out in parallel to:

- Engram memory (concepts, events, memory.md tiers)
- The full-text index (jobs, tasks, sessions, messages, files, agents, skills)
- The live skill catalogue
- The live tool catalogue
- Flow matches
- Fold (semantic)

Natural-language queries, per-source results, deduplicated and interleaved. Narrower tools exist (`memory_search`, `skills_search`, `fold_search`) but are follow-ups when the agent already knows the target.

Sandbox variant: clamped to workspace files only — no Fold, no skills, no cross-workspace.

## Learning loop — big-batch Engram

At session end, main agents spawn a learning sub-agent whose only job is to read the session digest and triage what's worth keeping. It applies the seven patterns on each learning candidate and lands each one in the right destination. **Sleep** runs periodically to consolidate: promote what keeps getting hit, demote what went cold, clean dead links.

Single-fact saves don't need the sub-agent — they go inline. The router skill decides.

## Creative compositions

- **Fold-attached customer workspace.** Attach Fold to a workspace that holds a company's past PRs, support tickets, and playbooks. Agents in that workspace can cite precedents by meaning, not keyword.
- **Teach once, know forever.** Correct an agent's behaviour with a skill edit (pattern 2). Future searches surface the corrected skill. You never correct the same thing twice.
- **Persona priming.** Put a tight set of operator preferences in a custom agent's AGENTS.md. The agent shows up talking in the right voice from turn one.
- **Suggestion pipeline for sandboxed agents.** Customer-facing agents can't edit their own rules, but they can file suggestions. Owners review periodically and apply the ones that belong.
- **Cross-agent learning.** A worker surfaces a tool quirk to main / coordinator via `teammate_message`; main decides whether to edit the shared skill so every agent benefits.

## Invariants

- `context_search` is the only first-call read tool.
- `fold/engram/memory.md` (or legacy `engram/memory.md`) is not force-loaded; it's reached on demand.
- Engram sub-agent spawns are big-batch only. Inline write is the default.
- Sandboxed agents write only via `suggestion_record`.

## Related skills

- `nano-loop` — the search / work / save skeleton (force-loaded)
- `agent-memory` — the seven routing patterns (load on save)
- `memory-main` / `memory-worker` / `memory-project` / `sandbox-remember` — style skills
- `easy-context-search` — deeper detail on the unified search tool
- `fold-search` — Fold directly
- `easy-workspaces` — Fold attachment and workspace file tools
