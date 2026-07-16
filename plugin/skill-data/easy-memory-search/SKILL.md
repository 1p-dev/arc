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

A memory system is a folder of structured knowledge with a defined contract. Engram is one. A public support KB is another. Personal notebooks are another. Same protocol, different shapes.

**The contract — files at the system root:**

- `README.md` — purpose / audience / owners. Its **first heading** (any level) is the system's title; a one-line `## Summary` near the top is the label shown beside its hits in another agent's search. Both are cached on the registry row (re-derived on a rescan).
- `READ.md` — the layout: which folders and categories exist, where to look for what.
- `WRITE.md` — the filing rules: where new entries go, naming, voice, when to update vs create.
- `system/access.json` — per-agent ACLs: `r` (read), `w` (write), `s` (include in this agent's default `context_search` fan-out).
- `system/settings.json` — sleep thresholds, the `memory_write_skill` (a `memory-style-*` skill), and the `zones` (below). Absent `zones` resolves to a sensible default set.

**Audience is binary:** `internal` (operator-only) or `public` (customers/bots/search engines may read — every save warns the agent to keep secrets out).

**On-disk shapes** — all registered the same way; the registry row's `workspace_path` + `system_root` locate each, so nothing hardcodes a path (agents read the contract, never a fixed layout):

- **A new shared / operator system** (`memory_system_create`) lives in the pinned **"Memory systems"** workspace: `memory-systems/memories/<slug>/`.
- **A new agent's own primary memory** lives inside that agent's workspace: `<agent-ws>/memory/` (indexed content under `.../memory/memory/`).
- **Legacy engrams** (`is_legacy_engram=1`, from the v0.2.2 upgrade) keep their `<workspace>/fold/` tree: contract files + `system/` + `inbox/` at the root, the untouched `engram/` content (concepts, events, the old `memory.md`) as a subfolder. Transitional — modernised to the shape above where a clean move is safe, else left working in place (the `<ws>/fold` root is shared with the agent's working corpus, so a perfect split isn't always possible). See `migrate-memory-systems`.
- Older installs may still keep a per-agent memory in a separate `workspaces/<agent>-mem` workspace; old and new homes coexist until migrated.

**Zones.** Under `memory/`, content is split into zones, each with a policy the `engram` agent honours: **curated** (`inbox` → `concepts`/`events`, continuously organised), **sharded** (`library/` reference — tidied mechanically, never by meaning), **organize-once** (`user/`, the operator's own drops — sorted once then left alone), **untouched** (a mount, never moved). The set lives in `settings.json` `zones`.

Systems are created via a plain-English chat (no folder pickers): the operator says what they want to remember and who reads it; the LLM drafts the contract and confirms before building. See `memory-system`.

A new system inherits the current chat's project. To place it elsewhere, call `project_list`, then pass that project's id or exact name as `project_id` to `memory_system_create`.

## Which memories you search — and how to change it

You don't auto-search every memory system. Your `context_search` fan-out includes a system only when:

- **you own it** (you're in its `owners`), or
- **you've been explicitly granted search** — your named row has `s: true`.

Read access alone — including the world-readable `*` row many internal systems carry — does **not** add a system to your search. That keeps other agents' memories out of your results by default.

**Discover** what exists: `memory_system_list` shows **every registered** system (slug, purpose, audience, categories, sleep state, Fold binding — no title or owners; `memory_system_get` has those) — including ones owned by other agents that you can't read. Judge "does this memory exist" from here, not from your `context_search` sources (which list only what you can already search). A system that's in the list but you can't read is **another agent's** — it exists; you just need access.

**Subscribe yourself** to a system you should be searching:

```
memory_system_search_access({ slug: "<slug>", include: true })    # add to your search
memory_system_search_access({ slug: "<slug>", include: false })   # remove
```

It's read-gated: you can only self-subscribe to an **internal** system you can **already read**, and it changes only *your* search context.

**Ask the operator** when you need more than that (they use `memory_system_update_access`):

- a system you **can't read** (you need read access first),
- a **public** system,
- adding/removing **another** agent.

So when told "use the X memory in your work": `memory_system_list` to find it → `memory_system_search_access({ slug, include: true })` → now `context_search` includes it. If it's in the list but you **can't read it, it's another agent's** — say so and ask the operator for read access, don't report it as missing. If the tool refuses (no read access / public), tell the operator exactly what you need.

## save_memory — one tool, smart routing

Agents call `save_memory` to find where a memory belongs. For memory systems it's a **guide tool** — it returns the target's READ.md (layout) + WRITE.md (filing rules) and the agent writes the file itself with `write` / `workspace_write_file`. It does not write memory-system files directly.

```
save_memory({})                                  # discovery: returns the systems writable by this agent
save_memory({ target_slug: "<system>" })         # returns that system's READ.md + WRITE.md + root path
save_memory({ skill: "<name>", lesson: "<one-liner>" })   # writes to the skill's NOTES.md (only direct-write route)
```

A bare `save_memory({ lesson })` with no target or skill is refused — there's no engram-core fallback any more. The tool checks `access.json` (read access to see the guide) and surfaces the audience so the agent knows whether a system is public before saving sensitive content there.

Sandboxed agents get jailed equivalents: `sandbox_memory_search` + `sandbox_search_get_file` read the systems they're granted, and floor `save_memory` serves the memory-system route only (the skill-notes route is refused in the jail). With no file-write path, their observations land via `suggestion_record` — see `sandbox-remember`.

## AGENTS.md — the priming slot

Every agent has an `AGENTS.md` at the top of its workspace that gets injected into the prompt every turn. Use it for rules that MUST influence every turn:

- Operator preferences ("British English", "terse replies")
- Load-bearing behavioural constraints
- Escalation contacts

Keep it lean — every byte costs every turn. Rough budget: under 30 lines. When a line stops earning its place, demote it via `save_memory`.

## context_search — the unified read entry point

`context_search` is the **only** read tool an agent should call first. It fans out in parallel to:

- Every Memory Space linked to the chat's project which the caller auto-searches
  — owner or named `s: true` row (the `*` row is ignored), resolved through the
  system's Fold project
- Workspaces linked to the chat's project which have a durable Fold binding
- The full-text index (jobs, tasks, sessions, messages, files, agents, skills)
- The live skill catalogue
- The live tool catalogue
- Flow matches
- Fold (semantic) — across standalone sources connected to the chat's project

Natural-language queries, per-source results, deduplicated and interleaved.

Fan-out is gated per Memory Space by both project membership and the
search-default: the space belongs to the chat's project, the caller is an
**owner** or has a named `s: true` row (the `*` row never counts), and the
space's Fold project resolves to a registered source. Plain `r` read access
never adds a space to the fan-out — it only lets the agent read that space when
targeted explicitly. A named ACL row overrides the wildcard row. Toggling a
project link or access flag takes effect on the next call; no daemon to bounce.

## Fold — semantic search

Fold is the semantic layer. It indexes content into vector embeddings so an agent can search by meaning rather than keywords. A memory system binds to a Fold project via its registry row (`fold_project` slug + `fold_project_id` UUID + endpoint URL + token var — the full identity, so the binding survives Fold-side renames and multi-endpoint setups). The access key remains in the referenced environment or credential store, never in `easy.db`. Workspaces and standalone project sources can also bind Fold projects. Agents usually reach Fold through `context_search` rather than directly.

**A memory system with no Fold project is invisible to `context_search` fan-out — effectively useless for recall until `memory_system_attach_fold` binds one.** `memory_system_create` now auto-attaches and verifies Fold for every new system (the result carries `fold_indexing` and per-agent `search_context`), so only older or hand-registered systems should ever be unbound.

## Full-text search index

A second, simpler index built by the search service over platform data: sessions, jobs, tasks, workspaces, agents, skills, and per-message content. Keyword queries land here. Event-driven updates mean new work is searchable almost immediately. Reachable via `context_search`.

## Session index

A metadata index of chat sessions — token counts, message counts, pins, last-used times. Drives the session list in the UI and lets agents quickly look up conversations by title or recency without replaying transcripts.

## Creative compositions

- **Public support KB + voice bot.** Build a `public` memory system holding FAQs and policies. Grant the bot search access (a named `s: true` row — read alone never joins the fan-out). A sandboxed bot reads its granted KB through `sandbox_memory_search` / `sandbox_search_get_file`; a non-jailed bot gets it in its `context_search` fan-out.
- **Teach once, know forever.** Correct an agent's behaviour with a skill edit. Future loads of that skill surface the correction. You never correct the same thing twice.
- **Persona priming.** Put a tight set of operator preferences in a custom agent's AGENTS.md. The agent shows up talking in the right voice from turn one.
- **Bulk-drop company docs.** A memory system's `library/` zone takes raw files (PDFs, exports, spreadsheets) — drop them in directly, or run a `memory-building` session where Easy files each one per the system's WRITE.md.

## Invariants

- `context_search` is the first-call read tool — it covers recall.
- For memory-system saves, `save_memory` is a **guide**: it returns the target's READ.md + WRITE.md and you write the file yourself. Don't guess a slug — `save_memory({})` lists what's writable for you. The only direct-write route is `save_memory({ skill, lesson })` → a skill's NOTES.md. There is no engram-core fallback.
- Memory systems are gated by `access.json`. Edit it via the Memories UI; changes take effect on the next call.
- The engram agent consolidates inboxes on a schedule, following each system's own WRITE.md.
- Sandboxed agents never write directly — they use `suggestion_record` (see `sandbox-remember`).

## Related skills

- `nano-loop` — the search / work / save skeleton (force-loaded)
- `agent-memory` — the save-side rule (load on save)
- `memory-system` — router for creating/managing memory systems
- `memory-building` — guided multi-turn sessions to fill a memory system
- `easy-context-search` — deeper detail on the unified search tool
- `fold-api` — Fold directly (router)
- `easy-workspaces` — Fold attachment and workspace file tools
