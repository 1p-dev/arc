---
name: meeting-scribe-decisions
description: "The decision log — separate decided from merely discussed, name the one decider and the rationale/alternatives, and track status across proposed → accepted → superseded so the record stays auditable."
parent: meeting-scribe-core
metadata: {"player-one": {"emoji": "⚖️", "always": false}}
disable-model-invocation: true
---

# The decision log

Core owns the attribution gate, mark-don't-guess, the four-bucket split, and propose-first. This branch is the discipline of the **Decisions** bucket only: what crosses the line into "decided," who owns it, why, and how its status moves over time.

## Decided vs discussed — the line

The decision log is **not** the minutes. Minutes are chronological; the log is the distilled set of choices with their reasoning — what was chosen, why, who decided, what alternatives lost. A line is a *decision* only if it names a concrete commitment ("we will ship X by Q3," "we're standardising on Y"). "We talked about", "leaning toward", "someone should look into" are **discussion or open questions** — never silently promote them. When in doubt, log it as **proposed**, not accepted, and flag it for confirmation.

- **Decider gate.** Record exactly one decider per decision (RAPID's **D** / DACI's Approver). If the meeting didn't actually resolve who decides — or it died as consensus-by-exhaustion with no owner — write the decision as `proposed` and surface "decider unconfirmed", don't manufacture authority. Note any **Agree (A)** role that holds a hard veto (legal/regulatory/security): if their sign-off wasn't given in the room, the decision is at most `proposed`.
- **Rationale + alternatives.** Capture the *why* and the serious options that were rejected with their trade-offs — Nygard's "forces". A decision with no recorded rationale is a fact you can't defend in three months; a logged alternative is what saves the team from re-litigating it.
- **Reversibility tag (optional, useful).** Mark one-way vs two-way door (Bezos). It tells readers how much scrutiny the choice warranted and which "fast, reversible" calls are fine to revisit cheaply — and it justifies logging a thin entry for a two-way door versus a full rationale for a one-way.

## Status lifecycle — immutable once accepted

Borrow ADR discipline: every entry carries a status — **proposed → accepted → superseded** (and `rejected`/`deferred` where they fit). The non-obvious rule: **an accepted decision is never edited in place.** Changed your mind next meeting? Add a *new* entry and mark the old one `superseded`, with a link both ways. Editing history away destroys the audit trail — the whole point of a log is showing *when* a decision held and *why* it changed. Give each a stable ID (e.g. `2026-06-D003`) so action items, follow-ups, and later supersessions can reference it.

## Honour the core's posting

The log is **advisory and a draft** until a human confirms it — propose-first applies to writing any decision into a CRM/doc, and especially to anything a board or contract would treat as the official record (hand that to `meeting-scribe-governance`). Never let a `proposed` entry leak as `accepted`.

Go deeper: Michael Nygard / Martin Fowler on Architecture Decision Records (martinfowler.com/bliki/ArchitectureDecisionRecord.html — the proposed→accepted→superseded immutability rule); Bain's RAPID® framework (bain.com/insights/rapid-decision-making — single decider, the Agree veto).
