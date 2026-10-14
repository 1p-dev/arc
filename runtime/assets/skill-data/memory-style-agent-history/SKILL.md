---
name: memory-style-agent-history
description: Compatibility writer protocol for an existing private agent Memory Space. Load it by exact name only when the Space's legacy contract or explicit operator configuration names memory-style-agent-history; current memory routing never selects it automatically. Do not use it to design or create a new Memory Space.
metadata:
  player-one:
    emoji: "🧠"
    always: false
disable-model-invocation: true
---

# Agent history style

> **Compatibility only.** Use this exact-name protocol only while an existing legacy Space's own contract or explicit operator configuration names it. Current routing never selects it automatically. Stop using it after Engram cleanup replaces that legacy contract.

A long-form private memory for an AI assistant — the kind of thing engram is. Drop entries fast as they happen; a periodic sleep pass sorts them into structured concepts. Operator-only by default; nothing here is customer-facing.

## When to pick this

- "Make a place for my assistant to remember things over time"
- "I want it to know who's who, what's happening with projects"
- "Track what I've done, decisions I've made, places I've been"
- "Engram-style memory for my AI"

## Audience

`internal`. Never public — this is private agent memory. The bot/customer-facing layer should never see this.

## Shape

```
<root>/
  system/                               operator config — NOT Fold-indexed
    settings.json
    access.json
  memory/                               ★ Fold-indexed zone — everything here is searchable
    inbox/                              pending entries
    concepts/
      projects/                         active and past projects
      people/                           anyone the operator knows or talks about
      places/                           locations, venues, travel destinations
      decisions/                        what the operator chose and why
      workflows/                        how things get done
      preferences/                      tastes, defaults, biases
      tools/                            external services, APIs, integrations
      problems/                         known issues, symptoms + fixes
    events/<YYYY>/<MM>/                 dated session digests, decisions, observations
    library/                            raw imported docs (optional)
    user/                               operator's own drop space — organised once, then hands-off
```

**Indexed zone:** only `memory/` is Fold-indexed (semantic search). `system/` and any root-level files are operator-only and never surface in `context_search`.

The concept folders are starting points. Add or drop based on the operator's life — a freelance designer doesn't need `tools/`; a developer doesn't need `travel/`. Ask in the interview if the operator mentions a domain that suggests adding a category (e.g. "I want to track investments" → add `concepts/holdings/`).

## Write protocol

**Inbox-first.** Anything the agent learns mid-session gets dropped into `<root>/memory/inbox/<YYYY-MM-DD>-<short-slug>.md` as a one-or-two-paragraph note. The sleep pass periodically reads inbox, dedups against `concepts/`, and promotes content into the right concept file or events file. Don't write directly to `concepts/` unless the entry is clearly an entirely new entity (a brand-new project, a person the operator just mentioned for the first time) — and even then, inbox is safer.

## Filing rules (used by the sleep pass)

1. Names a known person/project/place/tool/etc. that already has a concept file → append to that file.
2. Names a new entity in a recognised category → new file in that category folder, kebab-case slug.
3. A dated thing happened (meeting, decision, observation) → `events/YYYY/MM/YYYY-MM-DD-<topic>.md`.
4. Doesn't fit any concept and isn't dated → keep in inbox; operator will review.

## Naming

- Kebab-case slugs, lowercase, `.md`.
- One entity per file.
- Concept files under ~100 lines; split when they grow (e.g. one big project file → split by phase).
- Event files dated.

## Folder hygiene

Once any folder hits ~100 entries, shard:

- `people/` past 100 → shard by first letter: `people/m/morris.md`.
- `events/` past 100/month → already sharded by year/month; nothing more needed.
- `library/` past 100 → shard by topic or year.

## Cross-links

`[[name]]` linking by file slug. Concept files reference each other freely: a project file might say "led by [[morris]], uses [[stripe]]". Broken links tolerated; sleep cleans them.

## Voice

Operator-facing. Plain English prose. Frontmatter on every concept file (`created: YYYY-MM-DD`, `updated: YYYY-MM-DD`). No fluff, no AI-speak. Read like notes a careful human took.

## Compatibility boundary

Load this skill by exact name only when an existing legacy Space's own contract or explicit operator configuration names it. Follow that Space's `WRITE.md` for local overrides, and stop using the skill once Engram cleanup replaces the legacy contract. Sleep cadence is runtime-owned; this compatibility skill does not set it. Do not pass this skill to `memory_system_create`, generate contracts from it, or use its example folders to pre-shape a new Space.
