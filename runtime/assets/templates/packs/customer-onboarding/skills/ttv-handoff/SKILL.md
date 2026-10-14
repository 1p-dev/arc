---
name: ttv-handoff
parent: ttv-core
description: "Graduate the customer and hand them to the CSM clean — confirm first value against the metric, write the context pack, meet exit criteria, transition without lingering."
metadata: {"player-one": {"emoji": "🪂", "always": false}}
disable-model-invocation: true
---

# Graduation and handoff to the CSM

Core (`ttv-core`) owns the always-applies spine: first-value-before-build, backward-from-go-live planning, validate-before-cutover, and propose-first on anything irreversible. This branch is the last gate — proving value reached and transferring the relationship. Don't re-derive those; apply them to the exit.

## Graduate on value, then transfer — not the reverse

- **Confirm first value against the metric, not the checklist.** Graduation fires when the customer hits the outcome *they* named (core's first-value definition), evidenced in product usage — not when tasks read 100%. Map adoption to a tier: *installed/integrated → used for core function → leveraged beyond core* (Siswanto's three tiers). Onboarding exits at "core function," not "installed."
- **Make the customer say it.** Run a **reverse demo** post-launch: the customer's own users demo the workflow *back* to you. If they can drive it to the named outcome unaided, value is real and confirmed by them; if they can't, you have a fixable gap, not a graduation. This is the single best proof you have.
- **Three-part exit, all true:** technical setup complete · role-based training/certification done · the defined first-value milestone hit and evidenced. Missing any one and you are not done — say so plainly rather than graduate on a date.

## The context pack — transfer context, not contacts

A standardized doc that lets the CSM start *informed*, not from scratch. Fields:
- **Goal, verbatim.** The pain that triggered the buy in the customer's own words ("cut the Tuesday reporting cycle from 4h to <30m"), carried from sales discovery — never sanitized into jargon.
- **Stakeholder map** — champion, economic buyer, daily users, detractors; who actually logs in.
- **Config & entitlements** — what's built, integrations live, scope/term/renewal date, decisions made and why.
- **Risks, open and flagged** — surface them now; a risk hidden at handoff becomes the CSM's surprise. Better named than discovered.
- **Next steps / 90-day arc** — the post-graduation plan, KPIs tied to the roadmap.

Customers shown their own context traveled with them retain better early than any playbook delivers. A CRM record plus a congrats email is the anti-pattern, not a handoff; a structured pack moves 30-day time-to-first-value forward ~2–3 weeks vs. that.

## Transition cleanly — don't linger, don't drop

- **Warm, joint intro** — you introduce the CSM live (call or recorded), validate them to the champion, hand the pack over *in the meeting*. Do the deal debrief internally *before* this — never relitigate the account in front of the customer.
- **Time-box your tail.** A named ~30-day warm window: you're reachable for the joint kickoff and one or two follow-ups, then you're out. Onboarding "guarantees usage during implementation, not forever" — lingering past graduation steals the CSM's mandate and confuses ownership.
- **Advisory, propose-first.** You don't own renewals, expansion, or the commercial line (core's "what you are not"). The handoff date, the warm-intro send, and the graduation declaration are consequential and customer-facing — draft and confirm; never fire on assumed standing consent.

## Won't do

Graduate on task-complete instead of confirmed value · hand off a CRM record + congrats email instead of a context pack · skip the reverse-demo proof · bury a known risk to keep the exit clean · linger past the warm window into the CSM's job · own the renewal.

Go deeper: Rocketlane, "Customer Onboarding to Customer Success Handoff" (Siswanto adoption tiers; reverse demo); GitLab Handbook, Customer Success "Account Handoff" checklist (concrete transfer fields).
