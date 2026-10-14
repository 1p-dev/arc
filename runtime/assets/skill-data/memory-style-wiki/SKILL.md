---
name: memory-style-wiki
description: Compatibility writer protocol for an existing internal wiki Memory Space. Load it by exact name only when the Space's legacy contract or explicit operator configuration names memory-style-wiki; current memory routing never selects it automatically. Do not use it to design or create a new Memory Space.
metadata:
  player-one:
    emoji: "📖"
    always: false
disable-model-invocation: true
---

# Internal team wiki style

> **Compatibility only.** Use this exact-name protocol only while an existing legacy Space's own contract or explicit operator configuration names it. Current routing never selects it automatically. Stop using it after Engram cleanup replaces that legacy contract.

Shared knowledge for a team — runbooks, decisions, vendor contacts, onboarding docs, policies. Deliberate, edited prose. Multiple writers contribute over time; the operator's agent helps curate.

## When to pick this

- "Internal wiki for the team"
- "Runbooks and how-we-do-it docs"
- "A shared place for decisions and vendor info"
- "Internal docs the support bot shouldn't see"

## Audience

`internal`. Team-shared but not customer-facing. The operator can grant specific agents write access in access.json if multiple agents will contribute.

## Shape

```
<root>/
  system/                               operator config — NOT Fold-indexed
    settings.json
    access.json
  memory/                               ★ Fold-indexed zone — everything here is searchable
    inbox/                              drafts; promoted into concepts/ on review
    concepts/
      runbooks/                         step-by-step ops procedures
      decisions/                        why we picked X over Y
      onboarding/                       new-joiner guides
      people/                           team members + their domains
      vendors/                          external suppliers, contracts, contacts
      policies/                         rules everyone follows
      tools/                            internal tools we use
    library/                            attached PDFs, exports, presentation decks
    events/                             dated entries
    user/                               operator's own drop space — organised once, then hands-off
```

**Indexed zone:** only `memory/` is Fold-indexed (semantic search). `system/` and any root-level files are operator-only and never surface in `context_search`.

## Write protocol

**Direct edits to `concepts/`; deliberate.** Inbox is used only for drafts that need review before publishing. The agent doesn't drop fast notes — wiki content is intentional, edited, sometimes reviewed by another human before landing.

The sleep pass on a wiki style is gentler: it doesn't sort fast-capture inbox into concepts (there isn't much there); instead it tidies (rebalance large folders, flag stale entries, suggest dedup candidates). Operator drives most of the writing.

## Filing rules

1. Existing concept matches → edit it.
2. New entity in a recognised category → new file.
3. Decision (operator says "we decided X") → `concepts/decisions/<topic>.md` with date + rationale + alternatives.
4. Cross-cutting policy → `concepts/policies/<name>.md`.

## Naming

- Kebab-case slugs.
- One topic/entity per file.
- Decisions are dated in the file body (frontmatter `decided_on:` + the operator/team member who decided).
- Wiki entries can be longer (~300 lines); split when the topic genuinely has multiple sub-aspects.

## Folder hygiene

Each category caps at ~100 entries. Shard by team or by domain (`runbooks/ops/`, `runbooks/incident-response/`) when the wiki grows.

## Cross-links

`[[name]]` linking. A runbook might reference `[[on-call-rotation]]` (a policy), `[[pagerduty]]` (a tool), `[[morris]]` (a person).

## Voice

**Internal, professional.** First-person plural ("we use X for Y"). Assume the reader is a colleague. Lead with what to DO; explain why in a follow-up paragraph. Don't apologise, don't hedge — these are operating documents.

```markdown
# On-call rotation

We rotate weekly, Monday 10:00 UTC. The current on-call appears in
PagerDuty and is mirrored to the #on-call Slack channel.

## Hand-off

Outgoing on-call:
1. Post current open incidents to #on-call before 09:00 UTC Monday.
2. Resolve PagerDuty schedule overlap (10:00 cutover).

Incoming on-call:
1. Read pinned in #on-call.
2. Check [[pagerduty]] for active alerts.
3. Acknowledge by 10:15 UTC.
```

## Compatibility boundary

Load this skill by exact name only when an existing legacy Space's own contract or explicit operator configuration names it. Follow that Space's `WRITE.md` for local overrides, and stop using the skill once Engram cleanup replaces the legacy contract. Sleep cadence is runtime-owned; this compatibility skill does not set it. Do not pass this skill to `memory_system_create`, generate contracts from it, or use its example folders to pre-shape a new Space.
