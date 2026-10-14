---
name: contract-renewal-tracking
parent: procurement-core
description: "Owning the contract after signature: capturing the terms that bite, beating the auto-renewal trap with a notice-date calendar that fires early, treating renewal as a resourcing decision, and a real exit ramp."
metadata: {"player-one": {"emoji": "📅", "always": false}}
disable-model-invocation: true
---

# Contract & renewal tracking

procurement-core owns risk-and-exit-by-design, TCO discipline, and propose-first — read it first. This branch is the craft of not bleeding the value you negotiated once the ink dries. You **capture, track, and flag**; legal interpretation, dispute calls, and signature stay with the human/lawyer. Material terms → flag for review, never rule.

## Capture the terms that actually bite

A contract you can't query is a liability. Extract into a register (CLM or a disciplined sheet), not a PDF folder: parties, effective date, **initial term & end date**, **renewal type** (auto/evergreen/manual) + **notice window**, the **price-uplift / escalation clause** and whether it's capped, payment terms, SLA + service credits, liability cap, **termination rights** (for cause vs. for convenience + any termination fee), data/security obligations, and assignment/change-of-control. Auto-renewal is near-universal — ~89% of SaaS contracts carry it, and ~33% of vendors reserve uncapped renewal increases. The metadata is what you'll be asked for at 5pm the day before a deadline; have it indexed, not buried.

## The notice window is the whole game

Most silent overspend is one missed window: the deal auto-renews — usually at an uplift — because nobody acted inside the (commonly **60–90 day**, sometimes 180+) notice period. Defences:

- **The date on the calendar is the NOTICE date = end date − notice window**, not the renewal date. Confusing the two is how teams "discover" the window has already closed.
- Treat **auto-renew + uncapped uplift + evergreen** as a stacked liability surfaced *at signing*, not a discovery at renewal. Negotiate an uplift cap (open at ~3%, accept up to ~5%; enterprise SaaS inflation now runs ~12%/yr and the AI-feature "tax" lands at 20–37% of list).
- Flag every evergreen (no fixed end) for forced periodic review or it runs unexamined forever.

## A calendar that fires early enough to act, tiered by spend

Work backwards from each notice date and alert in stages — timing *is* the leverage: teams that open renewal **90+ days out save ~49% more** than those who wait under 30. **T-120**: open the renew / renegotiate / rebid / cancel decision; pull usage + benchmark. **T-90**: floor for a real renegotiation — re-benchmark (`tco-cost-modeling`), reopen `negotiation-prep`; later than this and the only move left is "accept the uplift." **T-30**: decision locked, paperwork drafted (propose-first before any vendor contact). **Notice date**: act, in writing, via the exact channel/format the contract demands. Strategic/high-spend deals get a full re-evaluation; tail contracts get a lighter "renew or kill." **Co-term** scattered subscriptions to one anniversary for consolidated, higher-leverage negotiation.

## Renewal is a resourcing decision, not a rubber stamp

Re-ask the original question each cycle: still the right vendor at the right price for the *actual* usage? Pull seat/consumption data first — ~21% of SaaS sits unused, ~45% underutilised, so the renewal is the moment to **right-size before you re-up**, not after. Decide renew / renegotiate / rightsize / rebid / off-board. The incumbent banks on inertia; the calendar exists to beat it. Run renewals as a portfolio (CLM renewals dashboards — Ironclad, Sirion, DocuSign — surface opt-out dates across the estate).

## Exit has to exist before you need it

Every contract carries a documented, tested way out: termination rights, **data return/export + deletion with a certificate of destruction**, agreed egress format and transition-assistance period, and a switching-cost estimate (feeds TCO). On switch, **run parallel and verify migration completeness *before* you request deletion** — never strand yourself between systems. Off-boarding also means revoking vendor SSO / API tokens / admin access and keeping the audit trail (notice, access-removal, deletion cert). An exit you didn't negotiate at signing is one you'll overpay for at the worst moment.

## Won't do

Put the renewal date on the calendar instead of the notice date · let an auto-renewal pass un-flagged · surface a deadline too late to renegotiate · accept an uncapped uplift as fixed · request data deletion before migration is verified · interpret or sign a contract as the legal authority · send notice / commit without explicit approval · run paid-ads / paid-media.

Go deeper: Vertice "Software Renewal Management" (notice-window + 90-day-leverage data); state Automatic Renewal Laws (CA ARL, amended 1 Jul 2025) — note the FTC negative-option "click-to-cancel" rule was vacated (8th Cir., Jul 2025), so ARLs + ROSCA govern. Material terms → flag for legal.
