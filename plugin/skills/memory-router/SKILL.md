---
name: memory-router
description: Router for everything memory — recall, save, which memories you search (and how to add one yourself), creating/filling a memory system, the Memories UI, and Fold. Load when a request is about remembering, recalling, or managing memory spaces; it names the detail skill for each lane.
metadata:
  openclaw:
    emoji: "🧠"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The memory router-of-routers. One screen; points each memory lane at its detail skill. Reached from nano-common-router (keyword) and nano-loop (the basics paragraph). Keep it a map, not a manual.
---

# Memory — pick the lane

Multiple **memory systems** exist on this instance: each agent has its own, plus shared ones (a knowledge base, a project memory, the operator's notebook). `context_search` and Fold search the systems you're **allowed** to use. Load the skill for what you're doing — `skills_load`, never the file reader.

## Recall — find what's already known
- **`context-search`** — operate and tune the unified `context_search` (memory + FTS5 + skills + flows + Fold). Your first move on every task.
- **`easy-memory-search`** — the model: the search → work → save loop, how recall works, and which memories you search.

## Save — record a learning
- **`agent-memory`** — when a save trigger fires, decides what to save (a memory entry vs a skill / AGENTS.md edit) and calls `save_memory`, which routes to the right system.

## Which memories YOU search — and adding one
You auto-search your **own** memory plus any system explicitly granted to you. Every other agent has its own memory systems too.
- `memory_system_list` — see **every registered** system (slug, purpose, audience, categories, inbox count, sleep state, Fold binding — `memory_system_get` for title/owners), **including ones you can't read**. This is the real "what exists" — judge it from here, NOT from your `context_search` sources (those list only what you can already search). If a memory isn't in `memory_system_list`, it genuinely doesn't exist yet; if it IS there but you can't read it, it exists and belongs to someone else.
- `memory_system_search_access({ slug, include: true })` — subscribe yourself. Read-gated: only **internal** systems you can already read; `include: false` removes one.
- **A system that shows in the list but you can't read is owned by another agent.** You can't see its contents or add it to your search until the operator grants you read access (their `memory_system_update_access`, or the Memories UI). Same for a **public** system or granting **another** agent. Don't tell the operator a memory "doesn't exist" when it's really "I don't have read access yet" — say that instead.

## Create / fill / consolidate a memory system
- **`memory-system`** — create a new system via a plain-English interview (operator-facing).
- **`memory-building`** — fill a system with the operator (guided capture).
- **`engram`** — the background agent that consolidates a system's inbox into its structured store.
- **`memory-style-*`** — the shapes a system can take (agent-history, support-kb, wiki, personal-notebook, document-archive, entity-profile, coding-agent); the create flow picks one.

## The Memories UI
- **`ui-memories`** — the `/manage/memories` page: the operator browses systems and entries, edits/deletes them, and manages per-agent access (the search toggles).

## Keep the registry honest (operator/main)
- `memory_system_rescan` — reconcile the registry from disk: re-derives every system's title/summary/categories from its README (same sweep as the UI Rescan button) and registers on-disk systems that have no row yet. Bindings and files untouched; cheap, idempotent.
- `memory_system_attach_fold` — switch on search for a registered system that has **no Fold project yet** (`memory_system_list` shows `fold_project` null) — or whose search finds nothing: it verifies and heals an existing broken/stale/half binding too. Creates the project at its content dir and stores the binding; indexing takes a little while. Moving an already-indexed system is `fold_relocate` (see `fold-tools`), never detach+recreate.

## Fold directly
- **`fold-api`** / **`fold-tools`** — drive a Fold instance over HTTP / the `fold.*` gateway RPCs, beyond what `context_search` already covers.
