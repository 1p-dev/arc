---
name: easy-memory-search
description: "How Easy remembers: the Search / Work / Save loop, memory systems (internal vs public), AGENTS.md priming, Fold semantic search, and the unified context_search."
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

Search is `context_search`. Work is whatever the task requires. Save is interrupt-driven — when something goes wrong, when a workaround is needed, when the operator corrects something, the agent stops and records before continuing.

Two skills enforce this:

- **`nano-loop`** — force-loaded. The skeleton + the triggers for when to save.
- **`agent-memory`** — loaded on demand at save time. Decides whether to save (or edit a skill / AGENTS.md instead), then calls `save_memory`.

Sandboxed agents (support bots, voice bots) have a separate path — see `sandbox-remember`.

## The save rule

**Save where the next turn's search will look.**

Memory is a routing problem. At save time, predict the recall cue: what question would a future agent ask that should surface this lesson? If no future search would hit the planned destination, fix the path (edit a skill, a flow, an AGENTS.md line) or don't save.

## Building a memory system — the guided capture session

Right after you create a memory system, Easy will offer to sit with you and help fill it. This is the `memory-building` skill: a short conversational loop where you paste content, drop files, or answer targeted gap-filling questions, and Easy saves each piece into the right place automatically.

The flow:

1. Easy looks at the memory system's structure (categories, write rules) and what's already there.
2. It opens with a short orientation: which system you're filling, what's covered, what's thin.
3. Then small loops — one question or one paste at a time. No 20-item form, no schema lecture.
4. Every save goes through the `save_memory` tool; you never have to know where files land.
5. Public-facing systems get a sensitivity check on each save (the tool warns about credentials, PII, internal info before publishing).
6. When you stop, Easy summarises what landed and (gently) flags any obvious gaps if you want to come back.

Trigger phrasings: "let's build out X", "help me fill the Y knowledge base", "I have a pile of docs for Z", "quiz me about what should be in W", or just accepting Easy's offer right after a create.

The `memory-building` skill is the orchestrator; it pairs with `memory-system` (create), `agent-memory` (per-turn save rule), and the `engram` agent (background consolidation).

## Memory systems

A memory system is a folder of structured knowledge with a defined contract: who can read it, who can write, how to file new content. Each memory system is its own Easy workspace. Two flavours:

- **`internal`** — the operator's own memory. Default for engram, project notes, anything not customer-facing.
- **`public`** — content exits the trust boundary. Customers, bots, search engines, attackers may read it. Every save warns the agent to avoid sensitive content.

Memory systems are created via a plain-English chat (no folder structures or technical pickers shown to the operator). The system asks what you want to remember, what it's for, who reads it; the LLM picks a sensible shape and confirms in plain English before building. See the create-memory-system skill (planned: `memory-system`).

Engram is one memory system. Public knowledge bases for support bots are another. Personal notebooks are another. Same protocol, different shapes.

## save_memory — one tool, smart routing

Agents call `save_memory` and it routes to the right memory system. It's the only way to write into memory — raw `write` / `workspace_write_file` / shell `cp` are forbidden because they skip access checks and get paths wrong.

```
save_memory({ content: "<body>", target_slug: "<system>" })    # explicit target
save_memory({ content: "<body>" })                              # discovery: returns writable systems to pick from
save_memory({ target_slug: "<system>" })                        # plan only: returns WRITE.md brief
save_memory({ lesson: "<one-liner>", skill: "<name>" })         # appends to skill's NOTES.md
save_memory({ lesson: "<one-liner>" })                          # engram/memory.md Core fallback
```

The tool checks `access.json` `w` flag before writing. If denied, returns a structured error with the access summary so the agent knows to ask the operator. For `public` memory systems, the tool returns a warning on first call; the agent re-reads its content for sensitive material before calling again with `acknowledge_public: true`.

Sandboxed agents have their own custom tooling (deferred).

## AGENTS.md — the priming slot

Every agent has an `AGENTS.md` at the top of its workspace that gets injected into the prompt every turn. Use it for rules that MUST influence every turn:

- Operator preferences ("British English", "terse replies")
- Load-bearing behavioural constraints
- Escalation contacts

Keep it lean — every byte costs every turn. Rough budget: under 30 lines. When a line stops earning its place, demote it via `save_memory`.

## context_search — the unified read entry point

`context_search` is the **only** read tool an agent should call first. It fans out in parallel to:

- Every memory system the caller has read access to (gated by `access.json` per system)
- The full-text index (jobs, tasks, sessions, messages, files, agents, skills)
- The live skill catalogue
- The live tool catalogue
- Flow matches
- Fold (semantic) — across attached projects

Natural-language queries, per-source results, deduplicated and interleaved.

Access is controlled per memory system. An agent reads from all systems where it has `r: true` — which means one agent can have many memory systems in scope, and `context_search` fans out across the lot. Toggling access in the UI takes effect on the next call; no daemon to bounce.

## Fold — semantic search

Fold is the semantic layer. It indexes content into vector embeddings so an agent can search by meaning rather than keywords. Each memory system gets its own Fold project (slug `mem-<system-slug>`) so search results stay scoped per system. Workspaces and project repos also have their own Fold projects. Agents usually reach Fold through `context_search` rather than directly.

## Full-text search index

A second, simpler index built by the search service over platform data: sessions, jobs, tasks, workspaces, agents, skills, and per-message content. Keyword queries land here. Event-driven updates mean new work is searchable almost immediately. Reachable via `context_search`.

## Session index

A metadata index of chat sessions — token counts, message counts, pins, last-used times. Drives the session list in the UI and lets agents quickly look up conversations by title or recency without replaying transcripts.

## Creative compositions

- **Public support KB + voice bot.** Build a `public` memory system holding FAQs and policies. Grant a voice bot read access. The bot answers customer questions from indexed content via `context_search`.
- **Teach once, know forever.** Correct an agent's behaviour with a skill edit. Future loads of that skill surface the correction. You never correct the same thing twice.
- **Persona priming.** Put a tight set of operator preferences in a custom agent's AGENTS.md. The agent shows up talking in the right voice from turn one.
- **Bulk-drop company docs.** A memory system's `library/` zone takes raw files (PDFs, exports, spreadsheets). Call `save_memory({ files })` with a directory of documents; the tool routes each file into shards by date / topic / type per the system's filing rules.

## Invariants

- `context_search` is the only first-call read tool.
- `save_memory` is the only save tool. It routes; agents don't pick folders or slugs.
- Memory systems are gated by `access.json`. Edit it via the Memories UI; changes take effect on the next call.
- Sandboxed agents never write directly — they use their own custom tooling (next round).

## Related skills

- `nano-loop` — the search / work / save skeleton (force-loaded)
- `agent-memory` — the save-side rule (load on save)
- `memory-system` — router for creating/managing memory systems
- `memory-building` — guided multi-turn sessions to fill a memory system
- `easy-context-search` — deeper detail on the unified search tool
- `fold-search` — Fold directly
- `easy-workspaces` — Fold attachment and workspace file tools
