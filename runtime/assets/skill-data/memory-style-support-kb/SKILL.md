---
name: memory-style-support-kb
description: Compatibility writer protocol for an existing public support Memory Space. Load it by exact name only when the Space's legacy contract or explicit operator configuration names memory-style-support-kb; current memory routing never selects it automatically. Do not use it to design or create a new Memory Space.
metadata:
  player-one:
    emoji: "📚"
    always: false
disable-model-invocation: true
---

# Customer support knowledge base style

> **Compatibility only.** Use this exact-name protocol only while an existing legacy Space's own contract or explicit operator configuration names it. Current routing never selects it automatically. Stop using it after Engram cleanup replaces that legacy contract.

Public-facing KB for support bots (Lo, voice bots, web chat) to answer customer questions from. Curated, edited, deliberate — not fast-capture. The operator publishes here; bots only READ.

## When to pick this

- "Knowledge base for our support bot"
- "FAQs and how-tos that customers / bots will see"
- "A place for our product docs that bots can search"
- "Drop our support content somewhere bots can use"

## Audience

`public`. Anything in `memory/` may be read by customers, bots, search engines, attackers. **The public-write warning is mandatory in WRITE.md.**

## Shape

```
<root>/
  system/                               operator config — NOT Fold-indexed
    settings.json
    access.json
    drafts/                             unpublished drafts — never indexed; publish by moving into memory/
  suggestions/                          optional legacy operator review area, never a bot write contract
  memory/                               ★ Fold-indexed zone — public-readable search
    inbox/                              quick capture — customer-searchable the moment it lands; NOT a draft space
    concepts/
      features/                         what the product does
      how-to/                           step-by-step guides
      troubleshooting/                  symptom → fix entries
      reference/                        lookup tables, limits, plan details
      release-notes/                    changelog entries by date
      glossary/                         terminology
    library/                            uploaded docs (PDFs, exports)
    events/                             dated entries in older shapes; release-notes/ usually covers them
    user/                               operator's own drop space — organised once, then hands-off
```

**Indexed zone:** only `memory/` is Fold-indexed and visible to customer/bot reads. Everything under `memory/` — **including `inbox/`** — is customer-searchable as soon as Fold syncs; a public system has no draft state inside `memory/`. `system/` and any legacy `suggestions/` folder are operator-only. Sandboxed agents submit observations through `suggestion_record`; the Memory Space does not provide their write channel.

## Write protocol

**Direct edits to `memory/concepts/<cat>/` files; deliberate.** Drafts that aren't ready to publish go to `<root>/system/drafts/` — `system/` is never indexed, so nothing there can surface in customer answers. Publishing = moving the file into `memory/`. Do NOT use `memory/inbox/` as a draft space: this is a public system, and everything under `memory/` — inbox included — is customer-searchable the moment it lands.

Bots do NOT write to inbox. Sandboxed/customer-facing agents use `suggestion_record`, which keeps their observations in the owner-controlled sandbox suggestion flow. The operator decides what, if anything, becomes public Memory content.

## Filing rules

1. Existing article matches → edit it.
2. New how-to / feature / troubleshooting entry → new file in the matching category.
3. Dated release → `release-notes/YYYY-MM-DD-<topic>.md`.
4. Not ready to publish → keep in `<root>/system/drafts/` (never indexed); move into `memory/` to publish.

## Naming

- Kebab-case slugs, lowercase, `.md`.
- One topic per file.
- Slugs in `troubleshooting/` name the symptom: `password-reset-not-arriving.md` not `check-spam-folder.md`.
- Articles under ~200 lines; split when a feature has many sub-aspects.

## Folder hygiene

Each category caps at ~100 articles. Shard by topic (`features/billing/`, `features/integrations/`) when the operator's product is large enough.

## Cross-links

`[[name]]` linking. A how-to might reference `[[refunds]]` (a feature) and `[[plan-tiers]]` (a reference table). Bots follow links during answer-composition.

## Voice

**Customer-friendly.** Short sentences, second person ("you"), no internal jargon, no employee names. Match the operator's brand voice if specified. Lead with the answer; explain the WHY only if it helps the customer act.

```markdown
# How do I cancel my subscription?

You can cancel from your account settings.

1. Go to Settings → Billing.
2. Click "Cancel subscription".
3. Confirm. You'll keep access until the end of your current billing period.

If you cancel and change your mind, you can resubscribe any time from the same page.

See also: [[refunds]], [[reactivation]]
```

## Public-write warning (MUST appear at the top of WRITE.md)

```markdown
> **PUBLIC system — read this before saving anything.**
> Content here may be read by customers, bots, search engines, and competitors. Do NOT save: credentials, internal hostnames, customer PII, unreleased product details, security info, internal pricing, or anything embarrassing if leaked. If unsure, file in an internal system instead.
```

## Compatibility boundary

Load this skill by exact name only when an existing legacy Space's own contract or explicit operator configuration names it. Follow that Space's `WRITE.md` for local overrides, retain the public-content warning, and stop using the skill once Engram cleanup replaces the legacy contract. Sleep cadence is runtime-owned; this compatibility skill does not set it. Do not pass this skill to `memory_system_create`, generate contracts from it, or use its example folders to pre-shape a new Space.
