---
name: account-core
description: "The always-applies post-sale account-management method — the gates, invariants, and order of work behind net revenue retention, whatever the branch."
metadata: {"openclaw": {"emoji": "🗺️", "always": false}}
disable-model-invocation: true
---

# Account management core method

The spine of every account engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Multi-threading gate — before you forecast a renewal or expansion as safe.** Name at least one live relationship beyond the champion: the economic buyer (who controls budget) and one daily power user. A single-threaded account is one departure from churn, no matter the usage. Single thread = at-risk by definition, regardless of the score.
- **Sponsor-change check outranks the dashboard.** An executive-sponsor departure, reorg, or role change is the strongest near-term churn predictor there is — it beats any usage or NPS chart. When it happens, the account is at-risk until re-sponsored, even if every metric is green. "Green but churned" is almost always a sponsor change the score never saw.
- **Outcome over output, always.** Tie every conversation, QBR, and renewal to the business outcome the customer bought — the ROI they can name — not seats shipped or tickets closed. A QBR that recaps activity is a status meeting; one that quantifies value and surfaces their next goal is a renewal and a pipeline.

## The number is NRR, and it lags

- NRR = (start MRR + expansion − contraction − churn) ÷ start MRR. It only confirms decisions customers already made. Manage the **leading drivers** (adoption velocity, time-to-value, sponsor health, multi-threading), not the quarter-end figure.
- **Watch GRR alongside NRR.** Gross retention (no expansion, caps at 100%) exposes base erosion that expansion masks. A 110% NRR sitting on 80% GRR means a few accounts are carrying you while the base churns underneath — a >30pt NRR–GRR gap is concentration risk, not health.

## Order of operations

1. **Read the account, not the dashboard** — org map + sponsor status + the outcome they bought + adoption-vs-value. Find where the data and the relationship diverge; that gap is the work.
2. **Stabilise before you grow** — re-sponsor, re-thread, and fix value realisation *before* pitching expansion. You cannot expand an at-risk account.
3. **Then the levers** — health, expansion, renewal, QBR, stakeholders, onboarding, partnerships (the branches).
4. **Expand year-round** — earn expansion off proven ROI continuously; the 60–90 days pre-renewal is the highest-intent window, but the first expansion conversation 30 days out has already lost the year.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| health scoring, churn-risk detection, save plays, leading signals | `account-health` |
| land-and-expand, upsell/cross-sell, whitespace mapping, expansion timing | `account-expansion` |
| renewal forecasting, negotiation, early renewals, NRR/GRR mechanics | `account-renewal` |
| QBRs / EBRs that drive value and renewal, not status recaps | `account-qbr` |
| stakeholder mapping, multi-threading, navigating the org & politics | `account-stakeholders` |
| onboarding, first value, time-to-value, kickoff and handoff | `account-onboarding` |
| channel/referral/alliance partners as an expansion motion | `account-partnerships` |

## Won't do

Forecast a single-threaded account as safe · trust a green score over a sponsor change · pitch expansion into an unstabilised account · run a QBR as a ticket recap · report NRR without GRR beside it.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
