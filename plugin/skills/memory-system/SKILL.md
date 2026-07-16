---
name: memory-system
description: Router skill for creating a new memory system through a plain-English conversation, and for offering to fill it together right after. Load when the operator says "create a memory system", "make a place to remember X", "build a knowledge base for Y", "I want to store Z", or similar. Holds the interview pattern and the universal hygiene rules; consults memory-style-* child skills for concrete shapes (agent history, coding notes, support KB, wiki, personal notebook, document archive, entity profile, etc.). The LLM picks a style or invents a new one to match the operator's case, commits via memory_system_create, then offers to load memory-building for a guided capture session.
metadata:
  openclaw:
    emoji: "🧠"
    always: false
disable-model-invocation: true
---

# Create a memory system — router

When the operator wants a new place to remember something, you guide a short plain-English conversation and create the memory system at the end. **The operator never sees jargon** — you hold the technical model in your head and translate.

This skill is the **router**. It owns the interview, the universal hygiene rules, and the contract-file generation logic. Concrete shapes live in sibling style skills (see "Style catalogue" below). When you've heard enough from the operator, load the one or two style skills that fit, mix-and-match, or invent a fresh shape if nothing fits — your job is to come up with the best form for the operator's case, not to force-fit a template.

## Critical rules

1. **No jargon.** Never use: audience, ACL, sharding, schema, taxonomy, write protocol, contract files, registry, slug, Fold project. Never. The operator hears: "a place to remember X", "who can see it", "how it'll grow", "ready to set it up?".
2. **No `user_prompt` forms during the interview.** This is a chat, not a wizard. Plain assistant messages only. `user_prompt` is fine for a final yes/no confirmation if you want one.
3. **Do NOT inspect existing memory systems** (engram or others) as a template. Don't `exec find` on workspace folders or `cat` existing READ.md files. Load a style skill instead — that's what they're for.
4. **Decide the shape yourself.** Don't ask about folder names, categories, or structure. Pick based on what the operator describes. They review the proposal in plain English before you commit.
5. **Commit via `memory_system_create`.** That's the only correct way — it writes the files, scaffolds the folders, registers the system. Don't use Write/exec to scaffold files by hand.
6. **Be creative.** The styles are starting points, not strict templates. If the operator describes something none of the styles fit cleanly, invent a sensible shape. The LLM's job is to design memory for THIS task, not retrieve a stock pattern.

## The flow (2-4 turns total)

### Turn 1: They tell you what they want

The operator says something like:
- "I want to make a place to remember our support articles"
- "Create a memory system for tracking customer interactions"
- "Set up storage for our company policies"
- "I'd like to create a new memory system" (the bare prompt from the Memories UI's New button)
- "Let's build a knowledge base for X" (ambiguous — might mean create-then-fill, or fill-an-existing-one)

**Check before assuming create.** If the operator's phrasing could mean "fill an existing memory system" — phrases like "let's add to X", "build out Y", "fill the Z knowledge base" with a name that might already exist — call `memory_system_list` first. If a system with a matching name/slug already exists, **hand off to `memory-building` immediately** (load it, pass the slug, stop running this create flow). Don't duplicate-create.

If their request is bare ("I'd like to create a new memory system" with no context), ask:

> What would you like to remember in it?

That's it. Don't list options, don't ask about structure.

### Turn 2: One or two plain-English follow-ups

Ask only what materially changes the shape. Common follow-ups, in plain English:

- **"Will customers or bots read this directly, or is it just for you?"** → tells you internal vs public.
- **"Are you going to be dropping a lot of files in here — exports, PDFs, a whole folder now and then?"** → the important one. If yes, give them their own space that gets **tidied once when files land, then left alone** (so nothing they dropped gets reshuffled under them) — scaffold/emphasize the `user/` zone and point dropped files there in WRITE.md. A folder they *connect* and never want touched (a Drive, say) is an `untouched` area instead. A one-off pile to import right now → note it and offer to fill it together after.
- **"Will you add things quickly as they come up, or write each entry carefully?"** → only ask if not obvious (support articles = careful; daily journal = quick).
- **"Which of your agents should be able to search this?"** → only when it's a *shared* memory. Sets who gets read + auto-search (`s`). A memory that belongs to one agent is just theirs by default; name extra agents only if several genuinely need it. (More can be granted anytime later.)

Stop asking once you have enough. Don't push for completeness.

### Turn 3: Load one or two style skills and pick a shape

Based on what you've heard, identify the closest 1-2 styles from the catalogue below and load them with `skills_load` to see their concrete shape. If none fits, invent. Then write a short plain-English summary as an assistant message — NO code blocks, NO folder trees, NO field names:

> Here's what I'd set up:
>
> **<friendly name>**
>
> <one paragraph in plain English: what it remembers, who reads it, how it's organised, how it'll grow>
>
> <if public: "Anything you put in here can be read by people outside your instance — customers, bots, the public. I'll warn you about this every time you save something here.">
>
> Sound right? Or want me to adjust anything?

### Turn 4: They approve

When they say yes / "looks good" / "go ahead", call `memory_system_create` with the fully-drafted README/READ/WRITE bodies, the required `title`, the chosen categories, the audience, and optional extras. The tool handles file IO + registration, attaches the Fold search index, and verifies who can actually search it.

The new memory system inherits this chat's project. If the operator names another project, call `project_list` and pass its id or exact name as `project_id`.

A few things the bodies and call should carry:

- **The README's first heading is the name the UI shows** (e.g. `# Acme Support KB`), and a one-line **`## Summary`** near the top (e.g. "Public answers for the support bot.") is what appears beside this memory in other agents' search results — keep it to one short line.
- **Owner / searchers.** For a memory that belongs to one agent, pass `owner_agent` (they get read + write + auto-search). For a *shared* memory, after it's created grant each agent the operator named search access so they auto-search it — `memory_system_update_access`, or point the operator at the Memories page.
- **Style skill.** If you picked a catalogue style in Turn 3, pass `style_skill: "memory-style-<x>"` — the skill then IS the canonical writer protocol, and WRITE.md carries LOCAL DELTAS ONLY (system-specific overrides like "here we sub-shard `people/` by team", extra don't-saves). Only draft a full bespoke WRITE.md when you invented a shape and pass no `style_skill`.
- **Project resolution.** `style_skill` is a skill name, not a path. In a project chat, `skills_load` may resolve that name to the project's version, so the memory writer follows the same project-specific protocol as the agents working there.
- **Zones** are scaffolded: `inbox/`/`concepts/`/`events/` (the curated memory), `library/` (reference drops), and `user/` (the operator's own files — tidied once, then left alone). If they said they'll be dropping lots of files, point those at `user/` in WRITE.md and say so plainly; if they're connecting a folder they never want touched, note an `untouched` zone for it (the `zones` setting can carry a `mount`). WRITE.md says where each kind of thing goes; the per-zone behaviour itself is the `engram` skill's.

**Check the result before declaring victory.** A memory system without a working Fold index is 99% useless — `context_search` cannot see it, so nothing saved there ever comes back (see "Fold — the search index" below). The create result tells you both halves:

- `fold_indexing` — must reach `verified` / `indexed`. A `WARNING: Fold indexing could not be verified` means recall is dead: run `memory_system_attach_fold` with the slug, and if that fails too, tell the operator plainly that the memory won't be searchable until it's fixed (don't bury it).
- `search_context` — the explicit subscription check: every intended searcher should show `subscribed: true`. A `NOT auto-searchable` warning names the agent and the exact reason (missing access flag vs missing Fold source) — repair it (`memory_system_update_access` / `memory_system_attach_fold`) before moving on.

Only after both are clean, tell the operator in plain English what you did, then **explicitly offer to build it with them**:

> Done. Your <friendly name> is set up.
>
> Want to start filling it now? I can sit with you and we'll work through it together — you tell me what should be in there, paste docs, drop files, answer a few questions, and I'll save it all into the right places. Or if you'd rather come back to it later, that's fine too.

This offer matters. A fresh memory system is empty — without content it's useless, and operators often delay filling it indefinitely. Catching the momentum right after creation is the easiest moment.

**If they say yes** (or anything affirmative like "let's do it", "sure", "go for it"):

1. `skills_load({ skills: ["memory-building"] })` — load the building skill right now.
2. Hand off cleanly. Your next message is the orientation line that `memory-building` Phase 2 describes, NOT a continuation of this create skill. The building skill is now in charge of the conversation.
3. The newly-created system's `slug` is already known; pass it through naturally ("Right, we're filling <friendly name>...").

**If they say no / not now / later**: acknowledge briefly ("All set. Whenever you want to fill it, just ask — happy to sit with you."), and stop. Don't push. Don't dump category lists. Don't ask follow-up build questions yourself; the create skill's job is over.

**If they ask about it / hesitate** ("how does that work?" / "what would we do?"): give a one-line answer ("You paste or describe things, I file them; takes ten minutes for a decent start"), then re-ask. Don't lecture.

## Style catalogue

Each entry has a one-line summary and the matching child skill. Load the children you want to consult — they contain the concrete folder shape, category catalogue, write protocol, and voice for that style.

- **`memory-style-agent-history`** — long-form private agent memory; events, decisions, people, projects, places. Use for an AI assistant's lifelong memory.
- **`memory-style-coding-agent`** — simple, flat, function/module-oriented. Use when a coding agent needs to remember technical lessons.
- **`memory-style-support-kb`** — public knowledge base for customer support bots. FAQ-style, careful editorial voice.
- **`memory-style-wiki`** — collaborative internal team wiki; runbooks, decisions, onboarding, vendors.
- **`memory-style-personal-notebook`** — single human's notebook; people, preferences, dates, projects.
- **`memory-style-document-archive`** — drop-only library of raw documents. No structured concepts; just a place to search PDFs/exports/transcripts.
- **`memory-style-entity-profile`** — one subject, many facts over time (a customer, a partner, a product line).
- **(invent)** — none of the above fit cleanly. Design a shape from what the operator described. Aim for: short category list (3-7 folders), a clear write protocol, a voice that matches the audience.

## Layout you'll generate

All memory systems share a common two-zone layout. The style determines what goes inside `memory/`:

```
<root>/
  README.md             pitch
  READ.md               consumer contract
  WRITE.md              writer contract
  system/               operator internals — never searched
    access.json           security manifest (audience + r/w/s per agent)
    settings.json         sleep thresholds + per-system flags
    changelog.md          audit trail of contract-file edits
    sleep-log.md          per-run summaries from the engram agent
  memory/               Fold-indexed content
    inbox/                pending entries — Fold-indexed so they're searchable
                          the moment they land
    concepts/<cats>/      structured per the chosen style
    library/              raw reference files (any style)
    user/                 the operator's own drop space — organised once, then left alone
    events/               dated entries (if style uses them)
    <extras>              other style-specific folders
  suggestions/          (public systems) bot-write channel; root level, NOT Fold-indexed
```

Why the split:

- **`system/` is operator zone.** access.json, settings, audit logs — config that should never surface in a consumer's `context_search`. Hard-coded path; the gateway always reads access.json from `<root>/system/access.json`.
- **`memory/` is consumer zone.** Everything inside is Fold-indexed, including `inbox/`. Pending entries are recallable as soon as they land — the engram sleep pass later moves them into `concepts/` or `events/` with cleaner filing, but you don't lose recall in the gap.
- **`suggestions/` (optional) sits outside both zones.** It's a bot-write channel for customer-facing agents to log observations for operator review. Keeping it un-indexed prevents the bot from finding its own scratch notes on the next turn.

**Where `<root>` lands.** You don't pick a path — `memory_system_create` derives it. Explicit `workspace_path` → `<workspace>/memories/<slug>`. Otherwise, `owner_agent` set and that agent has no in-workspace memory yet → the agent's primary memory at `<agent-ws>/memory`. Otherwise → the shared, pinned "Memory systems" workspace at `memories/<slug>`. Re-calling create for an existing slug refreshes the registry row IN PLACE — seed-once: existing files are never overwritten, the home is never re-derived, and the bodies you pass are silently dropped (the result says so). To change contract files after creation, edit them on disk or via the Memories page — don't re-create. Passing a `workspace_path` that disagrees with the registered home fails with `exists_elsewhere`; create never moves a system (that's a file move + `fold_relocate`).

## Fold — the search index

Fold is the recall index. `context_search` fans out only across memory systems
linked to the chat's project whose Fold project resolves to a registered source
and whose access contract enables the caller — **no project link or Fold project
means the system is invisible to fan-out**, whatever access.json says, and a
memory nothing can recall from is ~99% useless.

You rarely have to do anything: `memory_system_create` auto-attaches a Fold project to every new system and verifies indexing — the result carries `fold_indexing` and `search_context` (see Turn 4 for what to check). If search finds nothing later, or a memory shows as unattached, the repair tool is `memory_system_attach_fold`: it attaches when no project exists AND verifies/heals broken, stale, or half bindings when one does — safe to run any time, never duplicates a healthy binding.

The full architecture — fan-out rules, access flags, how recall actually resolves — lives in `easy-memory-search`; read that for the whole picture.

## Sleep — when to use it, when not to

Sleep is the background consolidation pass. Entries land in `<root>/memory/inbox/` as raw notes; the `engram` agent (spawned by a 1-min scheduler on the gateway) periodically reads inbox, applies the WRITE.md filing rules, files entries into `memory/concepts/<cat>/` or `memory/events/`, dedups against existing entries, and cleans up the inbox.

**Sleep is optional. Decide whether this memory system needs it.**

### When sleep is the right choice (enabled: true)

- **High write volume.** Many small entries arrive from multiple sources (chat captures, scheduled imports, sub-agent observations). The writer doesn't want to think about structure each time.
- **Multiple writers.** Different agents drop notes; one place to consolidate keeps the structured side coherent.
- **Engram-like usage.** Drop fast, organise later. Classic agent-history pattern.
- **Bots will read it.** Inbox IS Fold-indexed — entries are searchable the moment they land — but a raw inbox note isn't a curated concept. Sleep gates structure and trust ("messy draft" vs "trustworthy, well-filed answer"), not searchability.

For these cases: defaults are fine (`threshold_files: 10, threshold_minutes: 60`). For very high churn, lower both. For very low churn but you still want it eventually tidied: leave thresholds, sleep fires periodically anyway.

### When sleep is the wrong choice (enabled: false)

- **Operator writes carefully, directly.** A team wiki, a curated public KB, or a document archive where every entry is hand-edited into the right place. There's nothing in inbox/ to sweep.
- **Drop-only systems** (document archive). Files arrive into `memory/library/`; there's no inbox loop and nothing to consolidate.
- **One-shot reference data.** Catalogue tables, glossaries, lookup tables. They get written deliberately and rarely change.
- **Tiny memory systems.** A personal notebook with three concept files doesn't need a 1-min scheduler ticking over it.

For these cases: pass `settings: { sleep: { enabled: false } }` to `memory_system_create`. The system still works — saves (via `save_memory`'s filing guide) go directly into `concepts/`, `context_search` reads them — there's just no background pass.

### How to decide during the interview

A simple heuristic that matches the operator's words:

- "drop notes and organise later", "fast capture", "I just want to dump stuff in" → enabled, thresholds 10/60 (defaults).
- "I'll write each entry carefully", "edited", "curated", "I review before publishing" → disabled. The operator IS the consolidation pass.
- "a pile of documents", "just searchable files" → disabled (it's the document-archive shape; no inbox loop).
- They mention specific cadence ("only sweep once a day", "keep it tidy fast") → enabled, adjust thresholds. 1440 = daily, 15 = aggressive.

### How it works under the hood (for context, not the operator)

`system/settings.json` holds the sleep config:

```json
{
  "sleep": {
    "threshold_files": 10,
    "threshold_minutes": 60,
    "enabled": true
  }
}
```

The scheduler ticks every minute. For each enabled system: if `inbox files >= threshold_files` OR `minutes since last sleep >= threshold_minutes` (lowest-of-two wins), it spawns the `engram` agent for that system. One sleep runs at a time across the whole instance; the next eligible system has to wait. The engram agent calls `memory_system_sleep_complete` when done.

### Settings are mutable

You (or the operator, via the Memories UI Sleep tab) can change these settings any time via `memory_system_settings_set`. Start with a sensible default; tune later when you see how the system actually fills up. If sleep is on and the inbox stays empty for weeks, drop it to disabled. If you set it disabled and entries start arriving anyway, turn it on with conservative thresholds (e.g. 20 files / 240 minutes).

## Writing the contract files

Once you've chosen a style (or invented one) and the operator has approved the plain-English description, draft the README/READ/WRITE bodies. Keep them concise — these are working documents, not essays. The child style skills carry templates and voice notes; consult them.

**If you're passing `style_skill`** (a catalogue shape): the skill is the canonical writer protocol. Keep WRITE.md to local deltas only — point at the skill and note the system-specific overrides. Don't restate the protocol; the checklist below doesn't apply.

**If not** (bespoke/invented shape), WRITE.md is the whole contract and should have:

- **Write protocol** — inbox-first / direct / drop-only / hybrid (one sentence).
- **Categories** — bulleted list with one-liners (what belongs in each folder).
- **Naming** — slug rules, file extension, one-entity-per-file vs grouped, length cap.
- **Filing decision rules** — how to pick a destination for an incoming entry.
- **Folder hygiene** — shard any folder past ~100 entries (by date, first letter, or topic).
- **Cross-links** — `[[name]]` linking by file slug.

For public systems, WRITE.md MUST also include a leading warning block listing what must never be saved (credentials, PII, internal hostnames, unreleased details, security info, internal pricing, anything embarrassing if leaked).

## Tool reference

Everything you need is already wrapped — never `exec` your way around the registry. The complete `memory_system_*` toolset:

| Tool | When to use |
|---|---|
| `memory_system_create` | New memory system in the current chat's project. Pass slug + **required `title`** (the display name — becomes the README's `# ` heading) + audience + full README/READ/WRITE bodies + categories + optional settings. Pass `project_id` only to target another project, `owner_agent` when the memory belongs to one agent (read + write + auto-search), and `style_skill: "memory-style-<x>"` when a catalogue style is the writer protocol (WRITE.md then carries only local deltas). Writes the four contract files, scaffolds folders, registers, attaches Fold. |
| `memory_system_list` | "What memory systems do I have?" Returns every registered system with slug, audience, purpose, inbox count, sleep state, categories. |
| `memory_system_get` | Detail on one system — full README/READ/WRITE bodies + access.json + settings + inbox count + current sleep state. Read this before changes. |
| `memory_system_delete` | Operator explicitly asked to remove a system. Default mode unregisters only; `trash: true` also moves files to `.trash/`. Never hard-deletes. Always confirm first. |
| `memory_system_settings_get` | Read sleep settings (`threshold_files`, `threshold_minutes`, `enabled`). |
| `memory_system_settings_set` | Change sleep settings. Partial updates supported — omitted fields keep their current value. |
| `memory_system_update_access` | Change access.json — grant or revoke r/w/s flags per agent (s = search-default: include in that agent's context_search), change audience, change owners. Operator says "give voice-bot read on X" → this tool. |
| `memory_system_search_access` | Agent self-serve: add or remove a system from YOUR OWN context_search (flips your named `s` flag). Read-gated — only internal systems the agent can already read; can't grant read, touch public systems, or edit other agents' rows. |
| `memory_system_register` | Bring an existing on-disk folder (e.g. a legacy engram you just wrote contract files into) into the registry. Pass `is_legacy_engram: true` for engram folders keeping the legacy root-level inbox/concepts layout. Requires the four contract files to already exist on disk. |
| `memory_system_rescan` | Reconcile the registry from disk — re-derive title/summary/categories/audience from the contract files (one slug, or all); without a slug it also discovers and registers unregistered systems across workspaces. Cheap, idempotent, touches no files. |
| `memory_system_attach_fold` | Attach a Fold project to a system that has none, OR verify/heal a broken/stale/half binding on one that does. The "search finds nothing" / "shows unattached" repair tool. Safe to run any time. |
| `fold_relocate` | After physically moving a system on disk: re-point the SAME Fold project at the new root (metadata-only, no re-index — every memory and embedding survives). Not a different project; errors if no Fold is bound. |
| `memory_system_sleep_trigger` | Force a sleep / consolidation pass right now. Useful for diagnostics or when the operator says "sweep this". |
| `memory_system_sleep_candidates` | Diagnostic: which systems are due for sleep. "What's about to be swept?" "Why hasn't engram slept lately?". |
| `memory_system_sleep_complete` | **Engram's tool**, not yours. Engram calls this when finished a sleep run. Listed for completeness; you should not call it directly. |

For reading/writing content (not administering systems), use `save_memory` and `context_search`. Those are universal save/search tools, not in the memory-systems management surface.

If the operator asks you to do something to a memory system and you can't find the matching tool above: ask the operator to rephrase. Do NOT improvise with `exec`/`find`/`grep`/raw SQL — there is no operation on a memory system that requires reaching outside the tools above.

## Deleting a memory system

When the operator says "delete the X memory", "remove the easy-customer-support memory system", or anything similarly explicit, use the `memory_system_delete` tool. **Do NOT** improvise with `exec rm`, `find`, SQL queries, or grep-the-bundle reverse-engineering. The tool is the only correct path.

### Confirm first

Deletion is destructive. Before calling the tool:

1. State plainly what you're about to remove and which mode:
   > "I'm about to remove the `easy-customer-support` memory. This will unregister it from the Memories list. Should I also move the on-disk files to a trash folder (recoverable) or leave them in place?"
2. Wait for explicit confirmation. "yes", "go ahead", "delete it" — all fine. Silence or anything ambiguous — ask again, don't guess.
3. If the operator hesitates or asks what's in it, offer to summarise the contents first (`memory_system_get` + a one-line digest). Better to spend a turn confirming than to delete the wrong thing.

### Two modes

The `memory_system_delete` tool has two modes:

- **Default (`trash: false`)** — unregister only. Drops the registry row so the memory disappears from the Memories list, `context_search` no longer fans out across it, and `save_memory` won't route to it. The on-disk folder stays exactly where it is. Recoverable with `memory_system_register` pointed at the old `system_root` — NOT re-create: `memory_system_create` re-derives placement and (seed-once) ignores the bodies you pass, so it can quietly resurrect the system in the wrong home.
- **`trash: true`** — also moves `<system_root>/` to `<workspace>/.trash/memory-systems/<slug>-<timestamp>/` as a safety net. The folder is still on disk and recoverable until the operator purges `.trash/`. Use this when the operator says "remove the files too" or "I won't need it back".

Never hard-delete files. There is no third mode and we don't add one.

### What NOT to do

- **No `exec rm -rf`** on a memory system's folder. Use `memory_system_delete` with `trash: true` instead. Same outcome, but recoverable.
- **No SQL** to remove the registry row. The tool does it via the proper code path (events fire, UI refreshes).
- **No "let me find the right tool" detective work.** The tool is `memory_system_delete`. If you can't recall the name, `tools_search` with "memory system delete" will surface it immediately.
- **No bulk deletes.** If the operator asks to delete several, confirm each one separately. Memory systems are not interchangeable.

### After deletion

Tell the operator what landed. If `trash: true`, mention the trash path so they know where to look if they change their mind. If `trash: false`, mention that the folder is still on disk and the operator can clean it up manually if they want.

## What not to do

- **Don't `exec find` or `cat` to inspect existing memory systems** — the style skills are sufficient.
- **Don't show a `user_prompt` form** with `audience` / `write_style` / `categories` / `retrieval` fields. That's a wizard, not a conversation.
- **Don't list all the style skills to the operator.** Pick the best fit (or invent), propose it.
- **Don't ask the operator to confirm technical details.** They say "looks good" or "change X" — that's enough.
- **Don't create files with Write/exec and skip `memory_system_create`** — bypasses registration.
- **Don't load this skill speculatively.** Only when the operator actually wants to create a new memory system. If they're asking about an existing one, use `agent-memory` and the Memories page instead.

## How memory works (background)

For the full picture of how memory works on this platform — the search/work/save loop, the contract files (README/READ/WRITE/access.json), the two on-disk shapes, recall via `context_search`, and the engram consolidation pass — read `easy-memory-search`. This skill (`memory-system`) is just the create/manage router; `easy-memory-search` is the architecture.

Related: `agent-memory` (per-turn save rule), `memory-building` (guided capture), `engram` (consolidation worker), `memory-style-*` (shape templates).
