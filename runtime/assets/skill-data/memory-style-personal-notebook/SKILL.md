---
name: memory-style-personal-notebook
description: Compatibility writer protocol for an existing personal-notebook Memory Space. Load it by exact name only when the Space's legacy contract or explicit operator configuration names memory-style-personal-notebook; current memory routing never selects it automatically. Do not use it to design or create a new Memory Space.
metadata:
  player-one:
    emoji: "📝"
    always: false
disable-model-invocation: true
---

# Personal notebook style

> **Compatibility only.** Use this exact-name protocol only while an existing legacy Space's own contract or explicit operator configuration names it. Current routing never selects it automatically. Stop using it after Engram cleanup replaces that legacy contract.

A single human's memory: who they know, what they like, where they've been, what they're working on. Hybrid write pattern — quick notes go to inbox; curated entries get edited directly. The human owns the voice; the agent helps capture and organise.

## When to pick this

- "A place for me to keep notes"
- "Remember things about my contacts"
- "My personal notebook"
- "Where I jot down ideas and what's going on"

## Audience

`internal`. Just the operator. Not customer-facing. No bot writes (no suggestions/).

## Shape

```
<root>/
  system/                               operator config — NOT Fold-indexed
    settings.json
    access.json
  memory/                               ★ Fold-indexed zone — everything here is searchable
    inbox/                              quick notes
    concepts/
      people/                           friends, family, contacts
      places/                           cafes, restaurants, travel destinations
      projects/                         what the operator is working on
      preferences/                      tastes (food, music, gear, brands)
      ideas/                            things to revisit
    events/<YYYY>/<MM>/                 dated entries (meetings, days, milestones)
    library/                            saved articles, recipes, references (optional)
    user/                               operator's own drop space — organised once, then hands-off
```

**Indexed zone:** only `memory/` is Fold-indexed (semantic search). `system/` and any root-level files are operator-only and never surface in `context_search`.

The operator might want different categories — ask if they mention something specific ("track my running" → add `concepts/runs/`; "remember restaurants" → `places/restaurants/` exists). Adapt freely.

## Write protocol

**Hybrid.** Quick notes go to `<root>/memory/inbox/<YYYY-MM-DD>-<slug>.md` (the operator dictates them or the agent captures from chat). Curated entries — someone's birthday, a favourite restaurant — get edited directly in `concepts/`. The sleep pass moves inbox entries into the right concept files or into dated events.

## Filing rules

1. Mentions a known person/place/etc. → append to their concept file.
2. New person/place/project → new file.
3. Dated event (today's lunch, a meeting) → `events/YYYY/MM/YYYY-MM-DD-<topic>.md`.
4. Ephemeral ("remind me to email Sarah") → don't save; these belong in a task list, not memory.

## Naming

- Kebab-case for slugs.
- People: first name + last initial if needed (`morris.md`, `morris-d.md`).
- Places: name + city if needed (`blue-bottle-sf.md`).
- Concept files under ~100 lines; split when a person/project has many sub-aspects.

## Folder hygiene

`people/` past 100 → shard by first letter. `events/` already sharded by year/month.

## Cross-links

`[[name]]` linking. A dated event might mention `[[morris]]` and `[[blue-bottle-sf]]`.

## Voice

**Operator-facing, terse, warm.** First-person ("I met Morris for coffee"). Like a friend taking notes. No formality.

```markdown
# Morris

Example friend; works at Example Co. Lives in Exampletown. Coffee person.

- Likes: pour-over, IPA, dogs.
- Met: 2019.
- Last seen: 2026-04-02 at [[blue-bottle-sf]].
- Birthday: 1 January.

Has a cat. Plays the ukulele.
```

## Compatibility boundary

Load this skill by exact name only when an existing legacy Space's own contract or explicit operator configuration names it. Follow that Space's `WRITE.md` for local overrides, and stop using the skill once Engram cleanup replaces the legacy contract. Sleep cadence is runtime-owned; this compatibility skill does not set it. Do not pass this skill to `memory_system_create`, generate contracts from it, or use its example folders to pre-shape a new Space.
