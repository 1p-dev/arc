---
name: player-one-memory-search
description: "How Arc remembers: the Search / Work / Save loop, memory systems (internal vs public), AGENTS.md priming, Fold semantic search, and the unified context_search."
metadata:
  player-one:
    emoji: "🧠"
disable-model-invocation: true
---

# Memory and search

Arc doesn't start each conversation from scratch. Every agent runs a learning loop — search first, work, save anything worth remembering — and the platform indexes memory across several stores so future agents can recall without effort.

## The loop

Every turn, every agent:

```
1. SEARCH  →  2. WORK  →  3. SAVE
```

Search is `context_search`. Work is whatever the task requires. Save is interrupt-driven — when something goes wrong, when a workaround is needed, when the operator corrects something, the agent stops and records before continuing.

Two force-loaded skills enforce this:

- **`nano-loop`** — force-loaded. The skeleton + the triggers for when to save.
- **`nano-saving-memory`** — the direct save route. It saves from the `save_memory` answer already in the conversation, calling `save_memory` only when there is none, without another search or skill load.

Sandboxed agents (support bots, voice bots) have a separate path — see `sandbox-remember`.

## The save rule

**Save where the next turn's search will look.**

Memory is a routing problem. At save time, predict the recall cue: what question would a future agent ask that should surface this lesson? If no future search would hit the planned destination, fix the path (edit a skill, a flow, an AGENTS.md line) or don't save.

**Resident or searched.** The destinations are paid for differently, and that is where the line falls. `AGENTS.md` is resident every turn; a skill's `NOTES.md` is resident on every load of that skill, for every agent that loads it, whether or not the note applies. A Memory Space costs nothing until a search reaches it. So a note has to clear both halves — it relates to that skill, *and* it is needed on every load of it — and anything clearing only the first half goes to memory. Routing on the first half alone ("this is about that skill") is what silently turns skills into unsearchable knowledge bases and taxes every turn that loads them.

## Building a memory system — the guided capture session

Right after you create a memory system, Arc will offer to sit with you and help fill it. This is the `memory-building` skill: a short conversational loop where you paste content, drop files, or answer targeted gap-filling questions, and Arc saves each piece into the right place automatically.

The flow:

1. Arc reads the Memory Space's purpose and current contracts, then checks what is already there. A fresh space is expected to have no taxonomy yet.
2. It opens with a short orientation: which system you're filling, what's covered, what's thin.
3. Then small loops — one question or one paste at a time. No 20-item form, no schema lecture.
4. Arc fetches the Space's filing guide with `save_memory` once, then writes each item through the guarded Workspace target. You never have to know where files land.
5. Public-facing systems get a sensitivity check on each save (the tool warns about credentials, PII, internal info before publishing).
6. When you stop, Arc summarises what landed and (gently) flags any obvious gaps if you want to come back.

Trigger phrasings: "let's build out X", "help me fill the Y knowledge base", "I have a pile of docs for Z", "quiz me about what should be in W", or just accepting Arc's offer right after a create.

The `memory-building` skill is the orchestrator; it pairs with `memory-system` (create), the direct `save_memory` route for each capture, and the Engram agent's background consolidation.

## Memory systems

A Memory Space is durable, searchable knowledge with a defined purpose and contracts. A public support KB, an agent's role memory and a personal notebook use the same protocol but may develop very different shapes.

**The contract — files at the system root:**

- `README.md` — identity and purpose. Its first heading is the Space's title and its first non-heading paragraph is the routing purpose.
- `SUMMARY.md` — the canonical one- or two-sentence description shown with agent search results and other compact Memory Space references. Consumers use the complete file without clipping it. Existing Spaces temporarily fall back to the old README `## Summary` until cleanup creates this file.
- `RECALL.md` — Engram's optional compact overview: up to 16 relative links in each of Core, Conscious, Subconscious and Short-term. It is a fast path, not the indexed source of truth.
- `READ.md` — short pre-use guidance: the `SUMMARY.md` meaning, what belongs in the Space, when to remember it there and when recalling it may help. It links to `RECALL.md` but does not map folders.
- `WRITE.md` — short writer guidance: permitted intake routes and what a useful, retrievable note must contain. It does not expose Engram's internal taxonomy. A fresh Space begins with `new engram space, not slept yet`; Engram refines the provisional guidance during the first eligible sleep.
- `system/access.json` — legacy per-agent compatibility rows plus audience metadata. New sharing uses project/global connection policy.
- `system/settings.json` — sleep thresholds and mutation zones. An older file may retain `memory_write_skill` for compatibility. Current routing never auto-loads it, although an existing legacy contract may still request the matching hidden child skill by exact name until cleanup replaces that contract.

**Audience is binary:** `internal` (operator-only) or `public` (customers/bots/search engines may read — every save warns the agent to keep secrets out).

**On-disk shapes** — all registered the same way; the registry row's `workspace_path` + `system_root` locate each, so nothing hardcodes a path (agents read the contract, never a fixed layout):

- **A new shared / operator system** (`memory_system_create`) lives in the pinned **"Memory systems"** workspace: `memory-systems/memories/<slug>/`.
- **A new agent's own primary memory** lives inside that agent's workspace: `<agent-ws>/memory/` (indexed content under `.../memory/memory/`).
- **Legacy engrams** (`is_legacy_engram=1`, from the v0.2.2 upgrade) keep their `<workspace>/fold/` tree: contract files + `system/` + `inbox/` at the root, the untouched `engram/` content (concepts, events, the old `memory.md`) as a subfolder. Transitional — modernised to the shape above where a clean move is safe, else left working in place (the `<ws>/fold` root is shared with the agent's working corpus, so a perfect split isn't always possible). `modernise-memory-space` converts the layout, `migrate-memory-systems` moves the home.
- Older installs may still keep a per-agent memory in a separate `workspaces/<agent>-mem` workspace; old and new homes coexist until migrated.

**Zones.** Under `memory/`, zone policy defines what Engram may change: **curated** can be organised continuously, **sharded** can be reshaped mechanically without changing meaning, **organize-once** permits one pass over newly dropped material, and **untouched** cannot be moved. A new Space has a neutral curated `*` fallback inside the indexed root, with explicit `inbox` and `library` overrides. This grants Engram room to derive a taxonomy without guessing one at creation. Existing explicit zone arrays remain unchanged.

Systems are created via a plain-English chat with no folder picker. The operator says what they want to remember and who may read it; the platform creates only `system/`, `memory/inbox/`, `memory/library/` and provisional root contracts. Engram shapes the rest from real material during sleep. See `memory-system`.

A shared project Memory defaults to the current chat's project. It may instead be explicitly global. An agent's canonical primary follows only that owner across projects.

## Which memories you search

`context_search` includes:

- your canonical primary Memory, in every project;
- shared Memories connected to the current project (`use` or `manage`);
- shared Memories the project's parent and grandparent pass on, at the access that level has unless this project lowered or removed them (the `context-sources` skill);
- explicitly global shared Memories;
- existing positive named legacy rows, plus legacy shared owners as read/search compatibility.

`manage` adds write. `use` grants read/search only. The wildcard row never creates normal agent scope, and a primary never becomes shared through a project/global link.

**Discover** what exists: `memory_system_list` shows **every registered** system (slug, complete short summary, audience, sleep state and Fold binding; `memory_system_get` has title and owners), including ones owned by other agents that you cannot read. Judge whether a memory exists here, not from `context_search`, which shows only what you can already search. A system in this list that you cannot read belongs to another agent; you need access before using it.

Use `context_connections` or Project Knowledge to inspect and change shared project/global policy. `memory_system_update_access` exists only to maintain legacy ACL rows; do not create new named grants.

## save_memory — one tool, smart routing

Agents call `save_memory` to find where a memory belongs. For Memory Spaces it is a **guide tool**: `READ.md` confirms when the target fits, `WRITE.md` says where and how to write, and the guarded Workspace target supplies the exact boundary. The agent then uses `workspace_write_file` or `workspace_edit_file`. New ordinary notes go only to the inbox; intact retained source/reference files go only to `memory/library/`. A small, clear edit to an existing durable memory file is allowed. Agents do not create elsewhere, move or delete files, invent folders, or edit SUMMARY/RECALL/READ/WRITE/NOTES/system. Engram owns all wider maintenance. `save_memory` does not write Memory Space files directly.

```
save_memory({})                                  # each writable space: its ref and what it holds, with how to save said once
save_memory({ target_slug: "<ref or slug>" })    # requires write; returns the space's guide, headed by its ref: READ.md + WRITE.md + guarded inbox/library target
save_memory({ skill: "<name>", lesson: "<one-liner>" })   # writes to the skill's NOTES.md (only direct-write route)
```

Every memory space has one ref, the name every answer gives it: `arc://<host>/<id>` for this instance's own, `fold-space:<id>` and `fold-community://<host>/<id>` for connected ones. Older names (`fold:<slug>`, a slug) are still taken as input. A list shows a space's title beside its ref, `Ops notes (arc://…)`: a search's `Searched`, `Not searched` and `Skipped` lines, a hit's `[memory space …]` label, and `save_memory({})`'s locations (`Ops notes: \`ops\` arc://…`). Copy the ref (or the slug), never the title, into `sources` or `target_slug`.

A Space's guide says whether search reaches it here. One with no search index is **not searchable yet**: a note saved there is kept, and found only once an index is attached (its Memories page, Connect search, or `memory_system_attach_fold`; on an instance with no Fold of its own that tool refuses with `fold_not_configured`, so the Memories page is the step). Say so when you save there. A search that names no space lists the spaces it would have asked and could not, on its `Not searched` (or raw `Skipped`) line, with this step.

A bare `save_memory({ lesson })` with no target or skill is refused — there's no engram-core fallback any more. The tool uses the same primary/project/global/legacy resolver as `context_search` and surfaces the audience before sensitive content is saved.

In a sub-project, `save_memory({})` lists the project's own writable Spaces first and labels a Space it gets from a level above **from project <name>**. That project and the other projects under it can read such a Space, so save there only what is about that project, and keep what belongs to this one in its own Space. When the only writable Space comes from above, the tool returns the list instead of that Space's guide, so the choice is always an explicit `target_slug`.

Sandboxed agents get jailed equivalents: `sandbox_memory_search` + `sandbox_search_get_file` read the systems they're granted. They cannot WRITE memory at all — `save_memory` is off the jail floor and denied, because anything a jailed agent could store, a member of the public could plant. Their observations land via `suggestion_record`, a one-way channel to the owner they never read back — see `sandbox-remember`.

## AGENTS.md — the priming slot

Every agent has an `AGENTS.md` at the top of its workspace that gets injected into the prompt every turn. Use it for rules that MUST influence every turn:

- Operator preferences ("British English", "terse replies")
- Load-bearing behavioural constraints
- Escalation contacts

Keep it lean — every byte costs every turn. Rough budget: under 30 lines. When a line stops earning its place, demote it via `save_memory`.

## context_search — the unified read entry point

`context_search` is the **only** read tool an agent should call first. It fans out in parallel to:

- Every readable/searchable Memory Space from primary ownership, project/global policy or a legacy direct overlay
- Fold-bound Workspaces whose access comes from canonical ownership or a project/Global connection
- The full-text index (jobs, tasks, sessions, messages, files, agents, skills)
- The live skill catalogue
- The live tool catalogue
- Flow matches
- Team agents and Forge templates
- Fold (semantic) — across standalone sources connected to the chat's project or passed on to it from a level above

The caller's `query`, `query2` and `keywords` decide what is found. A ranker then reads the caller's `brief` against the deduplicated candidates and returns one list, best first, with the probability that the caller needs each item; `raw: true` returns the unranked per-source results instead. `player-one-context-search` covers writing the brief.

Project-only resources fail closed when no project is resolved. Primary ownership, global connections and legacy direct Memory overlays still work. Automatic sources are ordered primary, global, project, legacy, then standalone and Workspace sources; in a sub-project the parent's sources follow in the same order, then the grandparent's. More than eight automatic Fold sources are trimmed deterministically with a warning; any eligible Memory remains explicitly selectable.

## Fold — semantic search

Fold is the semantic layer. It indexes content into vector embeddings so an agent can search by meaning rather than keywords. A memory system binds to a Fold project through its slug, UUID, endpoint URL and opaque vault credential binding, so the relationship survives Fold-side renames and multi-endpoint setups. The encrypted access key never enters `1p.db`; only non-secret binding metadata does. Workspaces and standalone project sources can also bind Fold projects. Agents usually reach Fold through `context_search` rather than directly.

Memory Spaces are the normal durable semantic-memory layer and new Spaces are Fold-bound automatically. Project default and ordinary standalone Workspaces are working file areas, so they remain unbound unless the operator explicitly wants their files indexed by meaning. Project `use` or `manage` access alone does not create a Fold binding.

**A memory system with no Fold project is invisible to `context_search` fan-out — effectively useless for recall until `memory_system_attach_fold` binds one.** `memory_system_create` auto-attaches and verifies Fold for every new system through `fold_indexing`, so only older or hand-registered systems should ever be unbound.

## Full-text search index

A second, simpler index built by the search service over platform data: sessions, jobs, tasks, workspaces, agents, skills, and per-message content. Keyword queries land here. Event-driven updates mean new work is searchable almost immediately. Reachable via `context_search`.

## Session index

A metadata index of chat sessions — token counts, message counts, pins, last-used times. Drives the session list in the UI and lets agents quickly look up conversations by title or recency without replaying transcripts.

## Creative compositions

- **Public support KB + voice bot.** Build a public shared Memory holding FAQs and policies, then connect it to the bot's project with `use`. A sandboxed bot reads its granted KB through `sandbox_memory_search` / `sandbox_search_get_file`; a regular internal agent gets it through `context_search`.
- **Teach once, know forever.** Correct an agent's behaviour with a skill edit. Future loads of that skill surface the correction. You never correct the same thing twice.
- **Persona priming.** Put a tight set of operator preferences in a custom agent's AGENTS.md. The agent shows up talking in the right voice from turn one.
- **Bulk-drop company docs.** A Memory Space's `library/` zone takes retained source files such as PDFs, exports and spreadsheets. Ordinary extracted knowledge still enters through the inbox for Engram to classify.

## Invariants

- `context_search` is the first-call read tool — it covers recall.
- For Memory Space saves, `save_memory` is a **guide**: `save_memory({})` lists what is writable, each space with its ref and what it holds, and the guarded inbox target once, then you use guarded Workspace file tools. Do not guess a slug. The only direct-write route inside the tool itself is `save_memory({ skill, lesson })` to a skill's NOTES.md. There is no engram-core fallback.
- Memory Spaces use canonical primary ownership and project/global connection policy. Existing named ACL rows remain additive compatibility only.
- The engram agent consolidates inboxes on a schedule, following its base prompt and the Space's zone policy while keeping READ.md and WRITE.md useful for other agents.
- Sandboxed agents never write directly — they use `suggestion_record` (see `sandbox-remember`).

## Related skills

- `nano-loop` — the search / work / save skeleton (force-loaded)
- `nano-saving-memory` — the force-loaded save-side rule (save from the `save_memory` answer in the conversation)
- `memory-system` — router for creating/managing memory systems
- `memory-building` — guided multi-turn sessions to fill a memory system
- `player-one-context-search` — deeper detail on the unified search tool
- `fold-api` — Fold directly (router)
- `player-one-workspaces` — Fold attachment and workspace file tools
