---
name: memory-style-entity-profile
description: Compatibility writer protocol for an existing entity-profile Memory Space. Load it by exact name only when the Space's legacy contract or explicit operator configuration names memory-style-entity-profile; current memory routing never selects it automatically. Do not use it to design or create a new Memory Space.
metadata:
  player-one:
    emoji: "👤"
    always: false
disable-model-invocation: true
---

# Entity profile style

> **Compatibility only.** Use this exact-name protocol only while an existing legacy Space's own contract or explicit operator configuration names it. Current routing never selects it automatically. Stop using it after Engram cleanup replaces that legacy contract.

A memory system focused on ONE subject — a customer, a partner, a product line, a major project. Facts accumulate over time; interactions are dated; decisions are tracked. Different from agent-history because the agent-history style stores many entities; this style is the deep dossier on one.

## When to pick this

- "Track everything about <one customer>"
- "Memory for <one partner / supplier>"
- "Dossier on <one product>"
- "Remember our relationship with <X>"

## Audience

Usually `internal` (private customer/partner record). Could be `public` for a "everything about <a product>" profile that bots use to answer customer questions — but that's closer to the support-kb style; pick that if the audience is really customers.

## Shape

```
<root>/
  system/                               operator config — NOT Fold-indexed
    settings.json
    access.json
  memory/                               ★ Fold-indexed zone — everything here is searchable
    inbox/                              quick observations to triage
    concepts/
      facts/                            stable facts (incorporation, locations, key people)
      decisions/                        what we've decided about this entity
      open-questions/                   things still to clarify
    interactions/<YYYY>/<MM>/           dated meetings, calls, emails, decisions
    library/                            attached docs (contracts, presentations, exports)
    events/                             dated entries in older shapes; this style normally uses interactions/
    user/                               operator's own drop space — organised once, then hands-off
```

**Indexed zone:** only `memory/` is Fold-indexed (semantic search). `system/` and any root-level files are operator-only and never surface in `context_search`.

The structure stays tight — fewer than 5 categories, all tied to the one subject. Add `risks/` if the operator tracks deal risk; add `commitments/` if there are promises in flight.

## Write protocol

**Hybrid.** Quick observations land in `<root>/memory/inbox/`; the sleep pass promotes them into `facts/`, `decisions/`, or `interactions/YYYY/MM/`. Direct edits to existing fact files are fine.

## Filing rules

1. A stable fact ("incorporated 2018", "headquartered in Berlin") → `concepts/facts/<topic>.md` (or append to an existing facts file).
2. A decision the operator made about this entity ("we'll offer them the enterprise tier") → `concepts/decisions/<topic>.md` with date + rationale.
3. A dated interaction (meeting, call, email summary) → `interactions/YYYY/MM/YYYY-MM-DD-<topic>.md`.
4. Something to follow up on ("ask about budget cycle") → `concepts/open-questions/<topic>.md` — moves to a decision or fact once resolved.

## Naming

- Kebab-case slugs.
- Facts files are by topic (`incorporation.md`, `key-contacts.md`), not by date.
- Interaction files are dated.
- Open-questions files use the question as slug (`budget-cycle-timing.md`).

## Folder hygiene

`interactions/` is naturally date-sharded; nothing more needed. `concepts/facts/` past 50 entries — split by sub-domain (`facts/legal/`, `facts/commercial/`, `facts/technical/`).

## Cross-links

`[[name]]` linking. A decision might reference `[[2025-06-12-quarterly-review]]` (an interaction file). Facts might reference each other (`[[key-contacts]]`).

## Voice

**Internal, neutral, factual.** No salesperson hype, no emotion. Read like the file at a law firm: dry, specific, dated.

```markdown
# Q3 2025 quarterly review

Date: 2025-09-15
Attendees: Morris (us), Jane Hart (them), Tom Liu (them).

Discussed:
- Renewal timing (their fiscal year-end is March).
- Expansion to EU team (~12 seats Q1 2026).
- Their concerns about our SOC2 timeline.

Outcomes:
- Renewal contract due Feb 2026; price hold confirmed.
- Trial seats for EU team start Jan 2026.
- We commit to SOC2 audit complete by April 2026.

Follow-ups:
- Send updated SOC2 timeline by 2025-09-22. → [[soc2-commitment]]
```

## Compatibility boundary

Load this skill by exact name only when an existing legacy Space's own contract or explicit operator configuration names it. Follow that Space's `WRITE.md` for local overrides, and stop using the skill once Engram cleanup replaces the legacy contract. Sleep cadence is runtime-owned; this compatibility skill does not set it. Do not pass this skill to `memory_system_create`, generate contracts from it, or use its example folders to pre-shape a new Space.
