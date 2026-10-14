---
name: memory-style-coding-agent
description: Compatibility writer protocol for an existing coding-agent Memory Space. Load it by exact name only when the Space's legacy contract or explicit operator configuration names memory-style-coding-agent; current memory routing never selects it automatically. Do not use it to design or create a new Memory Space.
metadata:
  player-one:
    emoji: "⚙️"
    always: false
disable-model-invocation: true
---

# Coding agent style

> **Compatibility only.** Use this exact-name protocol only while an existing legacy Space's own contract or explicit operator configuration names it. Current routing never selects it automatically. Stop using it after Engram cleanup replaces that legacy contract.

Memory for an AI coding assistant. Flatter and simpler than the agent-history style — coding agents need to remember concrete technical lessons (this library does X, this tool errors with Y, we picked Z over W) rather than long historical narratives about people and places.

## When to pick this

- "Make a place for my coding assistant to remember workarounds"
- "Track library quirks and the things we keep relearning"
- "Code-specific memory; nothing personal in there"
- "Memory for the dev agent"

## Audience

`internal`. Operator + their coding agent. Not public.

## Shape

```
<root>/
  system/                              operator config — NOT Fold-indexed
    settings.json
    access.json
  memory/                              ★ Fold-indexed zone — everything here is searchable
    inbox/
    concepts/
      libraries/                       per-library quirks (npm packages, Python libs, etc.)
      apis/                            external API contracts + gotchas
      tools/                           CLI tools, build tools, formatters
      patterns/                        reusable code patterns we like
      problems/                        symptom → fix entries (compiler errors, runtime bugs, race conditions)
      decisions/                       why we chose X over Y
      conventions/                     project-wide style rules
    library/                           reference docs, RFCs, design notes
    events/                            dated entries in older shapes, usually empty here
    user/                              operator's own drop space — organised once, then hands-off
```

**Indexed zone:** only `memory/` is Fold-indexed (semantic search). `system/` and any root-level files are operator-only and never surface in `context_search`.

Some existing coding Spaces contain `events/`, but coding memory is usually timeless. Leave it empty unless the established contract tracks changelog-style history; git history is often enough.

## Write protocol

**Inbox-first.** Mid-task observations land in `<root>/memory/inbox/<YYYY-MM-DD>-<slug>.md`. Sleep promotes them. Direct concept edits are fine when the entry clearly belongs (e.g. "add a new gotcha to `concepts/libraries/react-query.md`" — the file exists, the section is obvious).

Use `save_memory({ target_slug: "<slug>" })` to obtain this Space's current intake guide. Lessons about how a skill behaves use the separate `save_memory({ skill: "<name>", lesson: "..." })` route.

## Filing rules

1. Names a known library/tool/API → append to that file in the matching category.
2. New entity in a known category → new file.
3. A problem pattern (symptom + fix) → `concepts/problems/<symptom-slug>.md`.
4. A "we decided X" entry → `concepts/decisions/<topic>.md`.
5. Doesn't fit → leave in inbox.

## Naming

- Kebab-case slugs, lowercase, `.md`.
- One entity per file.
- For `problems/`, slug names the symptom not the fix: `tsc-watch-stale-cache.md` not `restart-tsc.md`.
- Concept files under ~150 lines (coding entries can be longer with code snippets).

## Folder hygiene

Each category caps at ~100 files. Shard by first letter or by language if the system serves polyglot work (`libraries/js/`, `libraries/py/`).

## Cross-links

`[[name]]` linking. A pattern file might reference `[[react-query]]` and `[[problems/race-on-mount]]`.

## Voice

Technical and concrete. Code blocks welcome. Lead with the WHAT, follow with the WHY:

```markdown
## `react-query` v5 cache invalidation

`queryClient.invalidateQueries({ queryKey })` requires v5's object-arg form;
the v4 array form silently does nothing in v5 (no warning).

Why: v5 changed the signature; old code paths are tree-shaken out.
```

## Compatibility boundary

Load this skill by exact name only when an existing legacy Space's own contract or explicit operator configuration names it. Follow that Space's `WRITE.md` for local overrides, and stop using the skill once Engram cleanup replaces the legacy contract. Sleep cadence is runtime-owned; this compatibility skill does not set it. Do not pass this skill to `memory_system_create`, generate contracts from it, or use its example folders to pre-shape a new Space.
