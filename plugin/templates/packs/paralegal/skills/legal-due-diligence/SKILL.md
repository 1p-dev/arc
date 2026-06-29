---
name: legal-due-diligence
description: "M&A transactional diligence — data-room indexing, request-list tracking, and the data-room-as-disclosure trap that decides who eats the loss post-closing."
parent: legal-core
metadata: {"openclaw":{"emoji":"🗂️","always":false}}
disable-model-invocation: true
---

# M&A due diligence — data rooms, indexing, deliverable tracking

legal-core's gates (UPL, citation, privilege, locators) still bind. This is the transactional-specific craft.

## The thing that decides who eats the loss: the data room is not disclosure

Putting a document in the data room does **not**, by itself, qualify a representation — in US-style deals especially. "Mere reference to the data site will not suffice"; a fact disclosures the buyer only if it's a **specific entry on the disclosure schedule, cross-referenced to the rep it qualifies.** A seller who buries a problem in folder 14.3 and lists nothing has breached. So:

- Build the schedule **backwards from the reps and warranties**, section by section — not from what's in the room. The reps are a moving target until signing; track which draft you're scheduling against. The schedule is the deal team's job, not "left to the lawyers" — the business people inside the rep's "Knowledge" definition must sign off on each entry.
- Cross-reference with a **defined term** for any item that qualifies multiple reps, so updating it updates everywhere. A disclosure that doesn't map to a rep is noise; one that's missing is liability.
- **Sandbagging is the back door.** A *pro-sandbagging* (US default) clause lets the buyer claim on a breach it knew about — so sellers fight to keep data-room contents out of the schedules; a sandbagging-silent or anti-sandbagging deal makes buyer knowledge a defence. Know which regime governs before you decide whether a data-room doc needs scheduling. UK-style deals flip this: the whole disclosure bundle is "deemed disclosed" against all warranties **if fairly disclosed** — fair = enough detail to identify nature and scope, not a document dump.

## Setting up and running the room

- **Index taxonomy mirrors the request list and the buyer's review, not your internals.** Number every folder (1, 1.1, 1.2…) so a finding cites `§7.4` in Q&A and the schedule, not "the lease." Numbering is the citation system for the whole deal — adopt it day one; renumbering later orphans every reference.
- **Version/"as-of" hygiene is where confidence dies.** Final executed versions only; date + version in every filename; archive superseded copies out of the live tree. Multiple undated drafts of the same contract reads as "they don't know what's signed."
- **Run Q&A as a numbered queue in the room, never email.** Each question gets an ID, an owner, a status, and an answer that becomes part of the record — diligence findings get litigated later off this log.
- **Stage disclosure by tier.** Non-sensitive to early bidders; pricing, customer-level data, employee PII, and unredacted key contracts open to the final bidder near signing — not dumped up front "to be helpful."

## Two traps that bite hard

- **Gun-jumping / clean team.** Competitively sensitive material (forward pricing, customer-level data, bid books) between competitors goes to a **clean team** — people outside competitive decision-making, under a clean-team agreement — not the deal team. Retain the agreement, member list, and access logs; if antitrust investigates pre-close conduct, that file is your good-faith evidence. The FTC has imposed gun-jumping penalties for sharing that crossed the line.
- **AI extraction without traceability is worthless and dangerous.** A finding you can't trace to a source page doesn't go in a memo or a schedule — period. Models hedge *less* when they're wrong (more "clearly"/"definitely" on false output). Treat every extracted figure, date, and party name as unverified until you've opened the document.

## Track to closing, not to signing

Maintain the request-list tracker as a single artifact separate from the room: per item — provided / reviewed / follow-up / cleared. Schedules **bring down** to the closing date: between signing and close, re-review every newly disclosed item and any schedule update for what wasn't diligenced the first time, and confirm whether updates cure a breach or merely shift indemnity.

Go deeper: Morgan Lewis M&A Academy, "Due Diligence, Data Rooms and Disclosure Schedules"; Lewis Silkin, "US/UK M&A: Disclosure" (2024) on fair disclosure and sandbagging.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
