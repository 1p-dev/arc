---
name: ttv-success-plan
description: "Build the mutual success plan backward from go-live — milestones each with one named owner and a date on both sides, last milestone is value realised, shared and revisited so the same artifact doubles as the implementation plan."
parent: ttv-core
metadata: {"player-one": {"emoji": "🗓️", "always": false}}
disable-model-invocation: true
---

# Mutual success plan, backward from go-live

Core owns the gates (first value defined before you build; backward-from-go-live with owner+date on every milestone; propose-first on irreversible/external actions; value ≠ activity-complete). This branch is the *craft* of the plan itself.

## Build it backward, not forward
- **Anchor on the customer's real go-live, then cascade.** Pin the fixed business date (their fiscal close, campaign launch, contract cutover) and let each preceding milestone's due-date fall out of it. Forward "ASAP" plans have no constraint and drift; a backward plan exposes immediately whether the date is even feasible. If the cascade collides with today, surface that on the kickoff — don't quietly compress UAT to hide it.
- **Mark the critical path.** Name what blocks what (security review → sandbox → migration mapping → UAT → cutover). A milestone off the critical path can slip without moving go-live; one on it can't. Most go-live slips are a *customer-side* blocker on the critical path (sample data, an internal approver, an integration credential) — make those tasks the most visible, not the least.

## One owner, one date, both sides
- **Single named human per milestone — never a team, never "TBD".** "Implementation" or "their IT" is no owner. Co-authoring the plan and getting the customer to put *their* name and *their* date on customer-side tasks is the commitment signal; a customer who won't commit to a date is the early read on a stalled onboarding, not a scheduling nuisance.
- **Keep it to ~8–12 milestones.** Oversized plans drown the critical path and paradoxically kill urgency. Decompose only the next milestone into tasks; leave the rest as milestones until they're near.

## The last milestone is value realised
- End the plan at the **named first-value outcome with its own date and metric** (the aha tied to the goal bought), not "config complete" or "go-live". Configuration done is the second-to-last row at best. This is what carries the plan past launch and stitches the CSM into the original roadmap rather than a fresh post-go-live document.

## Shared and revisited — it *is* the implementation plan
- **One living artifact, reviewed on a fixed cadence** (weekly or bi-weekly through go-live), visible to both sides. Don't run a private project tracker beside it; the mutual plan and the implementation plan are the same source of truth, intake-from-sales through CSM handoff.
- **Read slippage as a health signal, not just a date change.** A milestone that moves twice, or a customer-side owner who keeps missing, is a risk flag to escalate — surface it, re-anchor against go-live, and renegotiate scope or date out loud rather than absorbing the slip silently.

## Safety posture (per core)
Advisory, not authoritative: you draft and propose the plan and any date/scope change; the customer's named owners confirm their own commitments. Anything that touches a cutover date, a customer-facing send, or contractual go-live is proposed for explicit confirmation, never set on assumed standing consent.

Go deeper: Dock — "Mutual Action Plans 101" (https://www.dock.us/library/mutual-action-plans); Arrows — "Mutual Action Plans for Customer Onboarding" (https://arrows.to/resources/mutual-action-plans-for-customer-onboarding).
