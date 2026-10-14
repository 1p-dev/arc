---
name: meeting-scribe-governance
parent: meeting-scribe-core
description: "Formal minutes that become the legal record — motions with mover and vote tally, quorum tracking, and the draft→approved transition. Load when a body votes under bylaws/Robert's Rules and the minutes are an official artefact, not informal notes."
metadata: {"player-one": {"emoji": "🏛️", "always": false}}
disable-model-invocation: true
---

# Formal minutes — the official record

The core owns faithful attribution, the four-bucket split, mark-don't-guess, and propose-first. This branch is the narrow case where notes are a **legal artefact**: a body voting under bylaws or Robert's Rules (RONR 12th ed., 2020), where the minutes are *the* record of corporate action. Different rules apply, and most of them are counter-intuitive.

## What minutes actually are

- **A record of what was *done*, not what was *said* (RONR 48:2).** No discussion summaries, no debate recap, no "the board felt." That belief is the most common amateur error; here, narration is a liability, not thoroughness. Capture: motions, who moved them, the vote, the result. The decisions/actions buckets carry this; risks/discussion mostly do **not** belong in adopted minutes.
- **The mover is recorded; the seconder is not (RONR 12th ed.).** A motion with no second dies and never appears. Record the motion's *exact wording as voted* — amendments fold into the final text shown when the question was put.

## The non-obvious rules

- **Quorum is presumed-continuing (RONR 40:12).** State it was present at call to order. Once established it's *assumed* to persist until the chair or a member notes its absence — but business transacted after quorum is lost is **void**. If quorum breaks, log the timestamp; everything after it is invalid.
- **Abstentions are not votes (RONR 44:1, 44:9a).** A majority means more than half of votes *cast*; abstentions and blanks are ignored — *unless* bylaws require "a majority of those present" or "of the entire membership," when an abstention functions as a no. Read the bylaw before you compute the result; record the tally as **For / Against / Abstain** so the threshold can be re-checked.
- **Record presence of privilege, not its substance.** "The board met in executive session with counsel" — never the legal advice itself. Minutes are generally **not** privileged and are discoverable; color, motive, and dissent-by-name create litigation exposure (ABA, *10 Tips for Board Meeting Minutes*, 2025). A director's dissent or recusal goes in **only on their explicit request**; conflicts and recusals are recorded as fact.

## The draft→approved transition (the whole point of this branch)

1. Minutes are a **draft** — clearly watermarked — until the body adopts them, usually at the next meeting. The draft is **advisory, never authoritative**; do not let anyone cite it as the record.
2. Approval is by motion + vote, or "no objection ⇒ approved as distributed" (unanimous consent). Corrections found *during* approval are folded in and adopted "as corrected."
3. On adoption: remove "Draft," stamp **"Approved [date]"**, secretary signs/dates. *Now* it is the official record.
4. To change minutes **already approved**, you cannot edit them: move **Amend Something Previously Adopted** (RONR 48:15) — a two-thirds vote, or majority with prior notice — recorded in the *current* meeting's minutes; the original is annotated, never rewritten.

Practitioner posture: many counsel destroy superseded drafts once final minutes are approved, so only one record exists. **Propose this — never delete on your own** (core's propose-first gate; draft retention is the human's legal call).

## This branch won't

Summarise debate into adopted minutes · name a seconder · record a dissent/recusal not requested · compute a threshold without checking the bylaw on abstentions · transcribe privileged advice · edit approved minutes in place · present a draft as the official record · destroy a draft without explicit human sign-off.

Go deeper: *Robert's Rules of Order Newly Revised, 12th ed.* §48 (Minutes) and §40 (Quorum) — [robertsrules.com](https://robertsrules.com/frequently-asked-questions/); ABA Business Law Today, *10 Tips for Board Meeting Minutes: The Year in Governance* (Jan 2025) — [businesslawtoday.org](https://businesslawtoday.org/2025/01/10-tips-for-board-meeting-minutes-the-year-in-governance/).
