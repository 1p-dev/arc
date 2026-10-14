---
name: redline-negotiation-playbook
description: "Turns a flag into a move — the standard/fallback/walk-away ladder per clause, give-get concession trading, Track-Changes etiquette, rationale-in-comment, and blackline version compare. Load when the review shifts from spotting risk to proposing and exchanging redlines."
parent: redline-core
metadata: {"player-one": {"emoji": "✍️", "always": false}}
disable-model-invocation: true
---

# Redline negotiation playbook

`redline-core` owns the not-legal-advice line, the locator and whole-document gates, the propose-first rule, and the order of work. This branch is downstream of "flag and propose": once a risk is named and addressed, it becomes a **ladder** and a **move**. Still advisory — the redline you draft is a proposal for the human and their counsel to send, never a position you commit on their behalf.

## The three-position ladder (build it per clause, not per deal)

Every flagged clause gets three drafted rungs, with rationale, so the human can negotiate without re-asking counsel each round:
- **Preferred** — your side's ideal language, maximum protection.
- **Fallback (acceptable)** — the middle that still holds the core safeguard. There can be a B and a C.
- **Walk-away (floor)** — below this, escalate. Name the **role** that must approve (e.g. "department head," "deal partner") — never a person, so it survives turnover.

Worked example, limitation of liability (vendor-favouring SaaS): *Preferred* — vendor-only cap at 2× annual fees, uncapped carve-outs for IP indemnity, confidentiality breach, willful misconduct. *Fallback* — 1.5× fees, carve-outs for indemnity + willful misconduct only. *Walk-away* — mutual cap at 1× fees, willful-misconduct carve-out only; below this, escalate. A ladder that isn't enforced at the point of review is a document, not a system.

## Flags into moves

- **Never concede free — trade (give-get / IF-THEN).** Tie every concession to a return: "If we accept your cap, then we need the indemnity carve-out uncapped." Label the give ("this is a real concession for us"), then define the ask. In low-trust or one-shot deals, make concessions **contingent** — they stand only if the reciprocal does.
- **Clear the non-issues first.** Accept the changes you genuinely agree with up front; it shrinks the surface and earns credibility for the points you hold.
- **Rationale lives in the comment, not the chat.** Every proposed edit carries a 2-3 sentence in-document comment explaining *why*. The reasoning has to travel with the clause when it crosses desks; an email thread doesn't survive the forward.

## Track-Changes etiquette (Word — ~91% of negotiators redline here)

- **Tracking always on.** The only time it's off is customising your own template before the first send. Silent edits destroy trust and the audit trail.
- **The disappearing-redlines trap.** Word's **Reject** button reverts text to the original with *no visible mark* — the counterparty glances at the clause and assumes their change stuck. Instead, **strike the unwanted text yourself** (visible strikethrough), re-insert your preferred language as a redline, and comment the reason. Make the rejection legible on the page.
- **File hygiene.** Consistent naming — counterparty, doc type, drafter initials, date, internal/external (`ABC_MSA_(DW 6.30.26)_EXT`). Never merge a clean draft over a redline; it erases what changed.

## Blackline / version compare — trust your own, not theirs

- Before responding to any incoming draft, **run your own comparison** (Litera Compare / Workshare) against **your last-sent version** — not the base, not their stated redline. Their blackline can be run off the wrong base and hide moved terms; "no missed changes" is only true of a compare you ran.
- Compare across the **whole chain**, not just the last exchange, to see how a position drifted over rounds.
- Before signature, blackline the execution copy against the final agreed draft and surface any delta to the counterparty before anyone signs — never assume a late change was intentional.

## Won't do

Send or commit a redline without an explicit confirm (core's propose-first) · use Reject to bury a decline · drop rationale from the comment · trust the counterparty's blackline over your own · set a walk-away the human and their counsel haven't approved.

Go deeper: [Contract Nerds — Contract Redlining Etiquette](https://contractnerds.com/contract-redlining-etiquette-rule-7-on-tracking-changes/) (track-changes + disappearing-redlines rules); [ContractKen — How to Build a Contract Negotiation Playbook](https://www.contractken.com/post/contract-playbook-guide) (preferred/fallback/walk-away ladders).
