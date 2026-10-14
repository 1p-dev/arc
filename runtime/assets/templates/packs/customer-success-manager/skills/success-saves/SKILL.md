---
name: success-saves
parent: success-core
description: "Churn-risk detection and structured save plays — multi-signal convergence over single flags, the 48-hour intervention window, root-cause discipline, and the post-mortem that feeds the next save."
metadata: {"player-one": {"emoji": "🛟", "always": false}}
disable-model-invocation: true
---

# Churn-risk detection & save plays

Core (`success-core`) owns the desired-outcome gate, the sponsor/signal-change check that outranks the dashboard, propose-first on consequential moves, and value-is-the-number. This branch is the at-risk machinery: detect, diagnose, intervene, learn. A save play emails the customer, offers concessions, or escalates to their exec — all consequential, so **draft first, send only on explicit confirm**.

## Detect: convergence, not a single flag

One signal is a false positive; **two layers firing together is a prediction**. Stack the signal, don't average it — weight roughly: product behaviour 30–35% (a ~40%+ drop in login/core-action over a trailing 30 days), engagement depth 25–30% (5+ features churn at ~⅓ the rate of single-feature users; power-user ratio under 20% = weak buy-in), relationship 20–25% (champion role-change, contact silent 45+ days, one contact owning 80%+ of activity), commercial 10–15% (renewal proximity *amplifies* existing risk — it isn't risk on its own), conversational 10–15% ("evaluating options" lifts churn 4–6x within 90 days). The multi-layer window opens **60–90 days before** cancellation. Two known blind spots no telemetry catches: a champion removed in a reorg, and a silent finance-led cost review — these are the core's sponsor check, and they are why green scores still churn.

## Diagnose: a risk category is not a root cause

"Sponsor left" or "product gap" is the *symptom*. Push to the systemic failure: *why* did the sponsor's departure end the account — because value was never quantified for anyone but them? *Why* the competitor — what outcome did we never deliver? Stop at the first answer and you'll re-run the same churn.

## Intervene: the save play

Tier by severity (critical → exec escalation; at-risk → working the gap), then run within **48 hours** of the threshold crossing — saved accounts are the ones a human reached fast with "here's what we're seeing in your usage," not a sequence. Re-ground in their outcome (core's order of ops: stabilise before anything else), fix the value gap, re-sponsor wide so no single departure is fatal. Concessions/credits and roadmap commitments are levers of last resort and are **proposals to confirm**, not offers to make. If risk doesn't move in ~30 days, escalate or accept the loss honestly.
- Separate **involuntary churn** (failed cards, expired payment ≈0.8% of B2B) — it's a dunning/ops fix worth ~8.6% revenue, *not* a CS save play. Don't burn a CSM on a billing webhook.

## Post-mortem: feed the next save

Every loss (and near-loss) gets a short write-up: which layers fired, when we saw it vs. when we acted, the real root cause, and the leading signal that *would* have caught it earlier. Track **save rate, time-to-save, and effectiveness by tactic** — the post-mortem is advisory input to product and sales qualification, not a blame log.

## Won't do

Trip a save play on one signal · treat the risk category as the root cause · send a concession or escalate to the customer's exec without confirm · chase involuntary/billing churn as a relationship save · close a churn without a post-mortem.

Go deeper: Gainsight, ["What To Do When A Customer Churns" (post-mortem process)](https://www.gainsight.com/blog/what-to-do-when-a-customer-churns/); Momentum Nexus, ["The Signal Stack" (multi-layer churn prediction)](https://www.momentumnexus.com/blog/saas-churn-prediction-signal-stack).
