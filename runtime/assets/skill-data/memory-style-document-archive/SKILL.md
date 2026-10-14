---
name: memory-style-document-archive
description: Compatibility writer protocol for an existing document-archive Memory Space. Load it by exact name only when the Space's legacy contract or explicit operator configuration names memory-style-document-archive; current memory routing never selects it automatically. Do not use it to design or create a new Memory Space.
metadata:
  player-one:
    emoji: "📦"
    always: false
disable-model-invocation: true
---

# Document archive style

> **Compatibility only.** Use this exact-name protocol only while an existing legacy Space's own contract or explicit operator configuration names it. Current routing never selects it automatically. Stop using it after Engram cleanup replaces that legacy contract.

A flat library of files. No pre-shaped concept taxonomy and normally no inbox filing: retained documents go straight to the library, then Engram handles any scheduled cleanup. Operator drops documents in; the agent searches them via Fold. Think "Dropbox folder you can search by meaning".

## When to pick this

- "I have a pile of company documents I want searchable"
- "Drop all our PDFs somewhere"
- "Archive of past contracts / policies / exports"
- "Search across these without organising them"

## Audience

Operator's choice — `internal` for private archives, `public` if the archive is meant to be surfaced (rare). Most archives are internal.

## Shape

```
<root>/
  system/                               operator config — NOT Fold-indexed
    settings.json
    access.json
  memory/                               ★ Fold-indexed zone — everything here is searchable
    inbox/                              (optional — usually empty for archives)
    library/                            EVERYTHING goes here
      <operator-organised subfolders>   the operator can group by topic, date, source, etc.
    events/                             dated entries in older archive shapes, usually empty
    user/                               operator drop space in older archive shapes
```

**Indexed zone:** only `memory/` is Fold-indexed (semantic search). The whole point of this style is bulk drops into `memory/library/` — they're searchable as soon as Fold indexes them. `system/` and any root-level files are operator-only and never surface in `context_search`.

This established style has no `concepts/`. Older archive Spaces may also contain unused `events/` and `user/` folders. The point is not to impose semantic structure: source files stay in `library/`, with operator-chosen subfolders when useful.

## Write protocol

**Drop-only.** Files land in `memory/library/` directly — the operator drops them via the Files UI, or the agent copies them in with workspace file tools. Fold indexes them automatically. For an individual note, `save_memory({ target_slug })` returns the filing guide and the agent writes the file itself. The agent doesn't classify or summarise — Fold indexes the content for semantic search.

The inbox normally stays empty because retained sources land in the library. When no inbox or cleanup work exists, the runtime records the scan without starting an agent turn.

## Filing rules

Use only when the operator wants help organising. Default suggestion:

1. By type: `library/pdfs/`, `library/spreadsheets/`, `library/transcripts/`.
2. By topic: `library/policies/`, `library/contracts/`, `library/marketing/`.
3. By date: `library/2024/`, `library/2025/` if the documents have dates that matter.
4. Mixed: `library/policies/2025/<file>.pdf` for everything.

If the operator says "just dump them" — leave it flat. Don't impose structure they didn't ask for.

## Naming

- Preserve original filenames where possible (operators recognise them).
- Lowercase + replace spaces with hyphens if normalising.
- No size limit other than what Fold can index.

## Folder hygiene

Past ~100 files in any single folder, suggest sharding by date or topic — but only if the operator wants. Some archives stay flat forever, and that's fine.

## Cross-links

Not used here. Documents are usually self-contained PDFs/exports; cross-link convention doesn't apply.

## Voice

N/A — the documents aren't authored by the agent. READ.md just describes what's in the archive and how to search it.

## Compatibility boundary

Load this skill by exact name only when an existing legacy Space's own contract or explicit operator configuration names it. Follow that Space's `WRITE.md` for local overrides, and stop using the skill once Engram cleanup replaces the legacy contract. Sleep cadence and enablement are runtime-owned; this compatibility skill does not set them. Do not pass this skill to `memory_system_create`, generate contracts from it, or use its example folders to pre-shape a new Space.
