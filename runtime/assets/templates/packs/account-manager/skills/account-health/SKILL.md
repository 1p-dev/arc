---
name: account-health
parent: account-core
description: "A churn model that fires before revenue moves: backtested leading signals over lagging usage, why composite scores hide the at-risk one, and the save play that doesn't paper over the cause."
metadata: {"player-one": {"emoji": "🩺", "always": false}}
disable-model-invocation: true
---

# Account health & churn-risk detection

account-core owns the sponsor-change check, multi-threading gate, and NRR/GRR framing — don't repeat them. This is the scoring-and-saving craft.

## Validate the score before you trust it (the step most teams skip)

- **Backtest, don't intuit, the weights.** Take accounts that churned 6–12 months ago and the ones that renewed; pull each one's signals at **90, 180, and 270 days before the event** and see which actually diverged. The signals present that far out are your real leading indicators; everything else is decoration. Most teams pick weights once and never check them against an outcome.
- **A score that isn't predictive is just reporting.** A usable model catches **~70% of churn with at least 30 days of lead time** while keeping false positives low enough that alerts stay credible. If it only goes red inside 30 days — or stays green into the renewal — it's a rear-view mirror.
- **Calibration sanity check:** if the score flags ~30% of accounts as at-risk but real annual churn is 5–10%, it's miscalibrated, and CSMs will learn to ignore it. Noise that everyone tunes out is worse than no score.
- **Fewer, sharper signals win.** Models on <5 high-quality signals out-predict ones cramming in 10+; extra inputs dilute the predictive ones. Drop signals that didn't separate churned from renewed in the backtest; add ones that did; lock, run a quarter, re-backtest. It's a loop, not a setup.
- **Models rot.** A static model loses meaningful accuracy within ~6 months as activation patterns shift (e.g. power users move from UI to API and "logins" stop meaning anything). Re-weight on a cadence; re-segment yearly.

## What the score can't see — and why green churns

- **Usage is lagging and often a vanity signal.** Logins/clicks ≠ value. Mandated adoption is the classic trap: an exec tells the team to use it, usage looks great, nobody perceives personal value, and it churns at the reorg. Score the **outcome they bought**, not activity volume.
- **Watch trajectory, not the absolute number.** A drop from 9.0 → 7.8 predicts churn better than a steadily mediocre 6. The slope is the signal; the level lies.
- **Billing is the highest-signal, lowest-latency input nobody scores** — it lives in Stripe/Chargebee, not the product-analytics tool. Autopay switched off, a downgrade, a delayed payment, scope shrinking: these fire early and are nearly impossible to fake. Wire billing in.
- **Composite scores mask the one signal that mattered.** Rolling everything into one green number averages a dying relationship against healthy usage. Run **signal-triggered plays alongside the score** — sponsor departs, QBR no-show, support escalation, billing change each fire their own alert regardless of the composite. The account nobody was worried about is the one that churns.
- **Legitimise CSM override, both directions.** Qualitative decay — champion quiet, juniors sent to QBRs, "we're reviewing options" — precedes any dashboard. A seasoned CSM's red on a green account should beat the formula.

## The save play (act on amber, never red)

1. **Diagnose the real change** — sponsor gone, value never realised, competitor in the building, budget pressure. The score says *that* it's slipping, never *why*.
2. **Re-anchor on the original pain** and the cost of the gap returning; re-sponsor and re-thread first if the loss is relational.
3. **Kill any product/support fire before the commercial conversation.**
4. **Re-commit on outcomes** — new metric, owner, date, tighter cadence. If it fails, escalate exec-to-exec; don't make a CSM carry a VP-level loss.
- **Don't save with a discount.** Price-retained customers churn again ~2.3× as often within 18 months — you postponed the loss and trained them to threaten cancellation for a deal. Root-cause saves run far more durable than reactive price concessions. A discount is a save that didn't happen.

## Won't do

Trust weights that were never backtested · call an account healthy on a green composite while a triggered signal is red · score login streaks as value · let one scorecard cover enterprise and SMB · save an account with a discount instead of fixing the cause.

Go deeper: Gainsight, "When a 'Green' Customer Churns" (churn-interview findings — mandated usage, passive sentiment decay); vandfort.com, "73% of Health Scores Can't Predict Churn" (lead-time / calibration thresholds and the backtest loop).
