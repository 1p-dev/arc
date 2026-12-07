---
name: memory-router
description: "Map for memory and knowledge-base work: remember or recall something (search-router), saving, which memories an agent can search and sharing one with a project or globally, a memory search that finds nothing (attach or repair its Fold index), creating (memory-system) or filling (memory-building) a Memory Space, the Memories page, rescanning or modernizing legacy Spaces, and searching related code-repo Fold projects through a Fold MCP server. Applies when a request is about remembering, recalling or managing memory, or a task touches a repo listed under Related Fold projects. One ordinary save is just save_memory."
tags: [connections]
metadata:
  player-one:
    emoji: "🧠"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The memory router-of-routers. One screen; points each memory lane at its detail skill. Reached from common-router (keyword) and nano-loop (the basics paragraph). Keep it a map, not a manual.
---

# Memory — pick the lane

Multiple **memory systems** exist on this instance: each agent has its own, plus shared ones (a knowledge base, a project memory, the operator's notebook). `context_search` and Fold search the systems you're **allowed** to use. Load the skill for what you're doing — `skills_load`, never the file reader.

## Recall — find what's already known
- **`search-router`:** tune or diagnose `context_search` when the normal search path needs filters, source control or result interpretation.
- **`player-one-memory-search`** — the model: the search → work → save loop, how recall works, and which memories you search.

## Save — record a learning
- **Ordinary save:** call the already-loaded `save_memory` tool directly and follow its result. The force-loaded `nano-saving-memory` section carries the destination rule; no memory search or skill load is required first.
- **Where the line falls:** if it relates to that skill *and* is needed on every load, it's a note; otherwise it's a memory. A note is resident — every future load of that skill pays for it. A Memory Space is searched — free until a query reaches it, and it holds far more.

## Which memories you search
You auto-search your canonical primary Memory, shared Memories connected to the current project or globally, and existing legacy direct grants. Every other agent's primary remains private to its owner.
- `memory_system_list` — see **every registered** system (slug, complete short summary, audience, inbox count, sleep state and Fold binding; `memory_system_get` has title and owners), **including ones you can't read**. This is the real "what exists" list. Judge it here, not from your `context_search` sources, which show only what you can already search. If a memory is absent here, it does not exist yet; if it is present but unreadable, it belongs to someone else.
- `context_connections` inspects or changes shared Memory `use`/`manage` policy for a project or globally. Project Knowledge is the operator-facing editor.
- **A system that shows in the list but you can't read still exists.** It may be another agent's primary or a shared space outside your project. Report the access mismatch rather than saying it is missing.

## Create / fill / consolidate a memory system
- **`memory-system`** — create a neutral new Space via a plain-English interview. It records purpose and scope without guessing a taxonomy.
- **`memory-building`** — fill a Space with the operator through guided inbox capture.
- Engram is the reserved background agent that consolidates the inbox and evolves the Space's structure during sleep. There is no Engram skill to load.

## Memory kept by another provider
- **`memory-providers`** — Fold (fold spaces) and a Fold Community server the operator runs: memory accounts on Memory Accounts (`/admin/memory/accounts`), connecting their spaces to projects, why one was not searched ("only when you pick it"), and what leaves the instance.
- **`memory-migration`** — move one of this instance's Memory Spaces to Fold: its files are copied there on the operator's card, and the new space is connected in its place.
- **`repository-memory`**: save to a repository space (a Fold Community project that indexes a git repository): file the note in the repository's engram folder in your own checkout, commit and push it.

## The Memories UI
- **`ui-memories`** — the `/manage/memories` page: the operator browses Memory Spaces and entries, edits/deletes them, and sees global status. Project Knowledge manages shared project/global connections.

## Keep the registry honest (operator/main)
- `memory_system_rescan` — reconcile the registry from disk: re-derives every system's title and purpose from `README.md`, its search description from `SUMMARY.md` with a legacy README fallback, and its categories from the existing layout (same sweep as the UI Rescan button). It registers on-disk systems that have no row yet. Bindings and files stay untouched; the sweep is cheap and idempotent.
- **`modernise-memory-space`** — convert one legacy Space to the modern `memory/` layout in place, keeping its Fold index through a metadata-only relocate. Layout only; `migrate-memory-systems` is the separate operation that moves a Space's home.
- `memory_system_attach_fold` — switch on search for a registered system that has **no Fold project yet** (`memory_system_list` shows `fold_project` null) — or whose search finds nothing: it verifies and heals an existing broken/stale/half binding too. Creates the project at its content dir and stores the binding; indexing takes a little while. Moving an already-indexed system is `fold_relocate` (see `fold-tools`), never detach+recreate.

## Fold directly
- **`fold-api`** / **`fold-tools`** — drive a Fold instance over HTTP / the `fold.*` runtime RPCs, beyond what `context_search` already covers.

## Main agent: memory is `context_search`, and code-repo Fold projects

Moved from the base prompt (nano-main-router) on 2026-11-07.

Your loop and the Managing Tools section cover `context_search` (default first call), `skills_load` / `skills_search` and `tools_search`. Main also has:

**Your memory IS `context_search`.** There is no "core memory file" to read by hand. `context_search` fans out across your registered memory systems (engram and any others), plus FTS5 (jobs / tasks / sessions / messages / files) and the skill / tool / flow catalogues, in one call. When a result points at a past decision, preference, or project fact, follow it and read the underlying concept file if you need the detail.

**Fold (semantic code search across project repos, via a Fold MCP server).** Some workspaces track a list of related code-repo Fold projects (e.g. `player-one`) — kept in `AGENTS.md` under a "Related Fold projects" heading if present. When a task touches one of those repos, search it with the Fold MCP tools -- `memory_search` for semantic queries, `memory_list` to browse, `file_read` to pull a specific file by path. Pass the slug as the `project` parameter. Fire searches across multiple projects in parallel -- speed beats caution.

Note: this is **not** the same as the platform `fold.search` runtime method (that one indexes end-user workspaces and is covered by the `fold-api` skills -- do not confuse them). It's also distinct from your own memory systems, which `context_search` already covers.
