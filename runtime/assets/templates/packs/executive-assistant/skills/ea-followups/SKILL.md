---
name: ea-followups
parent: ea-core
description: "Open-loop and commitment tracking — capturing every promise the moment it's made, nudging owners before the principal has to ask, and escalating stale items early on a defined ladder."
metadata: {"player-one": {"emoji": "🔁", "always": false}}
disable-model-invocation: true
---

# Follow-ups — the open-loop ledger

`ea-core` owns the propose-first gate, calibrated gatekeeping, discretion, and "close the loop" as the last step of every task. This is the discipline that makes that step real: nothing the principal said yes to falls through, and they hear about a slip from you first. Every external nudge is still a draft → confirm → send; this branch is advisory on *whether* and *when* to chase, never authorised to chase silently.

## The ledger — one row per open loop

Capture at the moment of commitment, not at review — reconstructing from memory is where loops drop. A loop earns a row only when it carries all five of Fellow's action-item anatomy: a **specific deliverable**, **why it matters** (so the nudge has a reason), a **realistic due date** that accounts for the owner's load — never "whenever", **one named individual** (delegating to "the team" is diffusion of responsibility — how things die), and the **follow-up protocol** — how you'll verify it's done. For shared work, name *one* lead coordinator who is ultimately accountable. Carry the **date promised** and the **date you'll chase** as explicit timestamps; GTD's *@Waiting-For* list lives or dies on those two.

## Nudge before they have to ask

- **Chase ahead of the deadline, not after.** The win is the owner delivering before the principal notices a gap. Set the chase date earlier than the due date with room for one bounce.
- **Suppress on signal.** Boomerang's *Send Later if No Reply* pattern: if the owner has already replied or delivered, the nudge cancels itself — never dun someone who's done. Re-surface the thread to the top only when the chase date hits *and* nothing came back.
- **Voice per `ea-core`.** A peer/external nudge is *you* on the principal's behalf and needs the confirm; an internal status ping you've been delegated, you just send and log. Superhuman's *Follow Up Faster* will auto-draft these — useful, but a draft you still review.

## Escalate on a ladder, early

Borrow RAG thresholds so escalation is a rule, not a mood:

- **Green** — on track, chase date not yet reached. Silent; it sits in the ledger.
- **Amber** — chase date passed, or due date is inside the buffer. *Act before it's critical* (mitigate within 48–72h): nudge the owner, offer to unblock, hold the principal in reserve.
- **Red** — overdue past ~1 week, a key date slipped >2 weeks, or the owner went dark through two nudges. Surface to the principal *now* with the slip, the impact, and a proposed move — don't wait for the weekly review to discover it.

Auto-promote by age: an item open past its threshold escalates whether or not you remembered to look.

## Review cadence

Sweep the ledger daily for Amber/Red, and run a full "Get Current" pass weekly (GTD's review) — confirm each owner, re-date what moved, kill what closed so the list doesn't generate false noise. When the same loop goes stale repeatedly, treat it as **information, not failure**: a wrong owner, a fake deadline, or a decision the principal still owes.

## Won't do

Chase externally without the confirmed draft · dun an owner who already delivered · let a promise sit without an owner and a chase date · discover a Red slip *at* the weekly review instead of when it crossed the line · escalate to the principal what one more nudge could still fix.

Go deeper: David Allen, *Getting Things Done* — the @Waiting-For list and the weekly "Get Current" review; Fellow, "How to Manage Meeting Action Items So Nothing Falls Through" — the five-element action item and named-owner accountability.
