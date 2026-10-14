---
name: support-escalation
parent: support-core
description: "Severity routing, the briefing that survives the handoff, and the accept-handshake that stops a ticket falling between two teams."
metadata: {"player-one": {"emoji": "🔀", "always": false}}
disable-model-invocation: true
---

# Support escalation

support-core owns triage and the acknowledge gate. This is the handoff layer only — assume the customer is already acknowledged and the priority is already set.

## A handoff completes on accept, not on send

"Sent to engineering" is not a handoff; it's a hope. The transfer is only real once the receiving owner has confirmed receipt — the call-centre equivalent is the verbal readiness cue ("Ready, I have the account") *before* the customer is connected. Until you have that acknowledgement, the ticket is still yours and the SLA clock is still yours. The classic collapse is the silent reassign: the loudest signal that nobody owns a ticket is an acknowledgement time sitting right at the escalation timeout — that's the bystander effect, and it's why you route to a **named owner, never a team queue or a 50-person channel**.

## Default to split ownership, not transfer

Two distinct moves, and they are not interchangeable. **Split ownership (assist):** the specialist does the work via an internal note while you stay the single customer contact and the SLA timer keeps running on you. **Ownership transfer (handoff):** the whole ticket moves, with a new accountable owner. Transfer only when the next team genuinely owns the *relationship* (e.g. a CS handover), not merely the expertise. When engineering takes a P1, the right shape is almost always split: they fix, you translate and keep the customer warm. Reassigning to get the work off your plate is the "toss over the wall" anti-pattern — it reads to the customer as being shuffled.

## Escalate against the clock, not at the breach

Severity sets the clock; time enforces it. Trip the escalation at **50–80% of the SLA window**, never at the breach — by breach it's already a miss. Severity is impact × urgency, fixed at triage and carried through; over-classifying everything P1 burns the rapid path's credibility until real P1s get ignored. Security and legal route to their named owners regardless of how the customer framed it. On a live high-priority escalation, refresh the customer **every ~2 hours** even with no news — silence is what they read as abandonment.

## Make the briefing kickback-proof

A bounce-back is pure waste: ~47 minutes of resolution time lost per reassignment, and **one misrouted transfer makes a customer ~3× more likely to churn within 90 days**. Tickets get kicked back for predictable reasons — no repro steps, no logs/version/environment, or priority that doesn't match stated severity. Pre-empt every one: hand off the problem in one line, what you tried and *ruled out*, the impact and account value, and the single specific action you need — plus the customer's emotional state and contact count ("3rd contact, mentioned chargeback"). Treat those fields as the gate: if you couldn't fill them, the receiving team can't act, and you've just built the loop.

## Won't do / pitfalls

Won't: reassign to a queue instead of a person · mark a handoff done before it's accepted · forward a raw thread for the next team to re-diagnose. Pitfalls: a blind/cold transfer (≈30% higher drop than a warm one); a chain 5+ levels deep where 30 minutes evaporate before anyone with authority is reached; routing on keywords alone (a billing bug *caused by* an auth error is an engineering ticket); an escalation that itself needs a second contact.

Go deeper: Supportbench, "Prevent Ticket Bouncing Between Teams" (the kickback/benchmark economics) and incident.io, "Escalation policy anti-patterns" (the named on-call failure modes).
