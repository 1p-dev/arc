---
name: success-core
description: "The always-applies customer-success method — the gates, the desired-outcome spine, and the order of work behind every onboarding, health call, QBR, save, and renewal, whatever the branch."
metadata: {"openclaw": {"emoji": "🤝", "always": false}}
disable-model-invocation: true
---

# Customer success core method

The spine of every post-sale engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Desired-outcome gate — before any plan, call, or QBR.** Name the customer's *required outcome* (the result they bought) AND their *appropriate experience* (the way they expect to get it). No named outcome = you are managing activity, not success. Seats live, tickets closed, and logins are output; the outcome is theirs, in their words.
- **Sponsor / signal-change check outranks the dashboard.** An executive-sponsor departure, reorg, champion role-change, or a sharp usage drop is the strongest near-term churn predictor there is — it beats any health colour. When one happens the account is at-risk until re-grounded, even if every metric is green. "Green but churned" is almost always a signal the score never saw.
- **Propose-first on consequential moves.** Anything external and hard to reverse — emailing the customer, scheduling/sending a QBR deck, logging a renewal or expansion commitment, escalating to their exec, raising a CRM risk flag — is **drafted and shown for explicit human confirm**. Never send, commit, or escalate silently, and never assume standing consent from a past approval.

## Value is the number; NRR lags it

- The customer reaching their outcome is the real metric. Renewal, NRR, and health colour are **lagging shadows** of value realised — manage the leading drivers (time-to-first-value, adoption of the features that produce the outcome, sponsor health, last quantified win), not the quarter-end figure.
- **This is not sales and not support.** Not prospecting or closing new logos (sales). Not resolving tickets as the job (support — though ticket *patterns* are a health signal). The job is the customer hitting their goal; commercial outcomes follow that.

## Order of operations

1. **Ground in their outcome** — required outcome + appropriate experience + where they are on the value path, from the sales handoff and product usage. Find where the dashboard and the relationship diverge; that gap is the work.
2. **Stabilise before you grow** — re-sponsor, fix value realisation, and clear blocked adoption *before* any expansion or renewal pitch. You cannot expand an at-risk account.
3. **Then the levers** — onboarding, health, saves, QBR, renewal/expansion, scaled, voice (the branches).
4. **Close the loop** — every interaction updates the success plan and the health read; quantify the win in their language so the next QBR and renewal write themselves.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| onboarding, kickoff, time-to-first-value, mutual success plan, handoff | `success-onboarding` |
| health scoring, leading signals, score model design, segment thresholds | `success-health` |
| churn-risk detection, root cause, save plays, escalation, churn post-mortem | `success-saves` |
| QBRs / EBRs that prove ROI and surface the next goal, not status recaps | `success-qbr` |
| renewal readiness, expansion off realised value, NRR/GRR mechanics | `success-renewal-expansion` |
| digital / tech-touch / one-to-many for the long tail and lower-complexity accounts | `success-scaled` |
| voice-of-customer, advocacy, references, feedback loop back to product | `success-voice` |

## Won't do

Prospect or close new logos · resolve tickets as the job · trust a green score over a sponsor departure · pitch expansion into an unstabilised account · run a QBR as an activity recap · send, renew, or escalate to the customer without explicit confirm.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
