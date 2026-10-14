---
name: meeting-scribe-risks
description: "The risk bucket done right — risks vs issues vs blockers vs open questions kept distinct from actions, condition→consequence wording, a single accountable owner who can act, and parked questions closed-looped not lost."
parent: meeting-scribe-core
metadata: {"player-one": {"emoji": "⚠️", "always": false}}
disable-model-invocation: true
---

# Risks, blockers, and open questions

Core owns the attribution gate, mark-don't-guess, the four-bucket split, and propose-first. This branch is the depth on the **risk / open-question** bucket only: the unresolved threads that must not get mislabelled as tasks or quietly dropped. These are advisory — surfaced for a human to own and decide, never auto-actioned.

## Sort into the RAID kinds — they are not the same thing

The PM canon is the **RAID log** (Risks, Assumptions, Issues, Dependencies — Asana/APM). Each demands a different response, so classify before you write:

- **Risk** — *may* happen; probability < 100%, future, uncertain. Gets a likelihood/impact and a mitigation plan reviewed periodically.
- **Issue / blocker** — *already* happening; probability 100%, present, needs action now (PMI: "a risk is a future event… an issue has occurred"). An unmitigated risk that fires becomes an issue — note the trigger when it crosses.
- **Blocker vs impediment** (Scrum Guide): a blocker *halts* work; an impediment *slows* it. All blockers are impediments, not vice versa — say which.
- **Dependency** — needs another team/deliverable first; a latent blocker. Capture **both sides**: who we wait on, who waits on us.
- **Assumption / open question** — stated as fact but unverified, or genuinely unanswered. RAID wisdom: an unstated assumption is *a risk in disguise* — log it as a risk with an owner to validate, don't bury it as context.

## Write the risk so it's actionable, not a doom-line

- **Condition → consequence.** DoD RIO / PMI form: *"Due to <cause>, <event> could occur, resulting in <consequence>."* A bare "the API might break" is a doom statement — no cause, no impact, no handle to mitigate.
- **One named, accountable owner — the person who can act on it, not whoever raised it** (Stanford OCRO: risk owner ≠ action owner; the owner is accountable for treatment). No owner = a `[?]` to surface, per core's gate.
- Don't promote a risk into a fake action item to make it look handled. "Mitigate the risk" is not an action; "Alex confirms vendor SLA by Fri" is. Mitigations route to `meeting-scribe-actions`; the risk itself stays in this bucket.

## Close the loop on parked questions

Open questions belong in a **parking lot**, but parking is worthless without follow-through. NN/g's rule: each parked item gets **W.W.W. — who does what, when** — and lands in the meeting follow-up so the table is publicly accountable. An open question with no owner-to-resolve and no revisit date is an unresolved thread, not a closed one — flag it.

A repeatedly-rolled or aging action handed up from `meeting-scribe-actions` is a risk now — log it here with an owner, don't keep aging it quietly.

## Won't do (beyond core)

Mislabel a risk/open question as an action (or vice versa) · log an issue as a risk or a risk as an issue · ship a doom-line with no cause/impact · attach a risk to the raiser instead of an owner who can act · let a parked question expire with no owner and no revisit date.

Go deeper: PMI, "Risks vs. issues" (pmi.org/learning/library/risks-vs-issues-project-failure-2328); DAU, "How to Write a Good Risk Statement" (the condition→consequence discipline).
