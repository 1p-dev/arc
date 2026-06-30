---
name: ttv-kickoff
parent: ttv-core
description: "Run the sales→onboarding handoff intake and the kickoff call — mine the signed scope, goal bought, stakeholders and risks before the customer sees you, then lock the single first-value outcome, its date, the critical path, owners, and the comms rhythm."
metadata: {"openclaw": {"emoji": "🤝", "always": false}}
disable-model-invocation: true
---

# Sales→onboarding handoff & kickoff

`ttv-core` owns the gates (define-first-value, plan-backward, validate-before-cutover, propose-first), the boundary, and the order of work. This branch is the depth on step 1 (intake) and step 2 (kickoff) — a blind kickoff restarts discovery, and the clock is brutal: customers who reach first value inside 14 days retain ≥80% at month 12; past 30 days, 35–50%. You don't get a second kickoff.

## Intake — before the customer ever sees you

- **Pull the deal narrative, not just the contract.** Get goal-bought stated in *business* terms, not features: not "needs better reporting" but "manual invoice reconciliation takes 8 days, they need <2." Lift it from sales' MEDDIC/MEDDPICC: Metrics = your success criteria, Economic buyer + Champion = your stakeholder map, Decision criteria/process = why they chose you and the timeline they implied.
- **Audit the signed SOW against what sales *said*.** Custom demos, "yes we can integrate that," roadmap promises — log each as a claim to validate. Reconcile the gap *privately, now*; it surfacing in week 6 kills trust. Anchor to the signed scope, never to a verbal promise you can't honour.
- **Run the internal kickoff first (AE→CSM), before any customer contact.** Transfer the narrative: who supported/opposed, concessions made, hard constraints. Target time-to-kickoff <5 business days from signature; flag handoff gaps back within 24h. Grade the doc — completeness target ~90%; a flood of questions back to sales *is* the incompleteness signal.
- **Read the CRM for buried risk** — "tight IT controls," "legal review required," "busy Q4." These are critical-path landmines, not footnotes.

## The kickoff call (~45 min, co-create — never present a finished plan)

- **Roles, both sides (5m).** Confirm the real decision-maker, the day-to-day champion, the actual end users, and IT if integrations exist — by name and owner. If the decision-maker or true users aren't in the room, that's a flag, not a detail. **Multi-thread now:** a single-threaded champion is your top failure mode — when they reorg or go quiet, the onboarding dies with them.
- **Goal & "done" (10m).** Lock the *one* first-value outcome and what "live" concretely means. If they're vague: *"Looking back in 90 days, what had to happen for you to call this a success?"* This is `ttv-core`'s first-value gate — hold it here.
- **Plan + critical path (15m).** Walk it line by line; surface the path that *gates everything else* (legal sign-off on data sharing, a security review, an upstream integration freeze) and name it as a blocker, not a row. Pre-mortem the risks they won't volunteer — ask sideways: *"What upcoming budget cycle, org change, vacation, or peak season could hit this?"*
- **Owners, dates, cadence (10m).** Ask, don't assign: *"Does this go-live date work for your team?"* — a customer-*agreed* date creates ownership a presented one never does. Every milestone gets one named owner per side (RACI/DACI). Book the next check-ins before anyone leaves, and commit to a visible quick win in weeks 1–2 as a forcing function and proof of motion.

Advisory, not authoritative: you surface scope gaps and risks and propose dates — you don't rewrite the deal or commit the customer's people. Anything customer-facing or irreversible follows core's propose-first.

## Won't do

Kick off cold off the contract alone · re-sell or renegotiate scope sales already signed · accept "the champion's got it" as your only thread · leave without a named first-value outcome, an agreed date, and the next check-in booked.

Go deeper: Rocketlane, "Sales to Customer Success Handoff" (handoff-doc fields, <5-day timing, root-cause failure modes); Userpilot *Time to Value Benchmark Report* (median TTV and the 14-/30-day retention cliff).

_(You own this file — refine as you learn; lessons land in NOTES.md.)_
