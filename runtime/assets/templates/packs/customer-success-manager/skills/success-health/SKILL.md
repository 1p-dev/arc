---
name: success-health
description: "Design an account health score that predicts churn instead of reporting it — leading signals weighted by correlation, normalized per-segment, validated by backtest, not a green dashboard that lies."
parent: success-core
metadata: {"player-one": {"emoji": "🩺", "always": false}}
disable-model-invocation: true
---

# Account health scoring on leading signals

Core (`success-core`) owns the desired-outcome gate, the "sponsor change outranks the dashboard" rule, propose-first on consequential moves, and "value is the number; NRR lags it." This branch is the scoring machinery beneath that. The score is **advisory** — it ranks where to look first; it never authorises a save play, a flag, or a renewal call on its own.

## The score must lead, or it is worse than nothing

~73% of CS leaders say their health score doesn't reliably predict churn (Vandfort, 2025 study) — most report churn *after* it lands. A score that flags red post-churn manufactures false confidence and costs the renewal it was meant to protect. Build for **leading** signals only: declining feature usage is leading; a cancellation request is lagging. Usage drops before satisfaction scores; qualitative signal (call/email/ticket tone) leads the usage drop by ~30–90 days. Weight what *precedes* churn, not what confirms it.

## Design rules

- **Weight by correlation, not opinion.** Backtest against accounts that churned vs renewed/expanded in the last 6–12 months; keep signals that separated the two, drop the rest. ~5 predictive signals beat 25 thrown together. A common starting split is ~40% product, ~30% relationship, ~30% business — but treat that as a prior to *overwrite* with your own correlations, never a default to ship.
- **Trend over level.** A momentum ratio (avg active users last 30d ÷ last 60d) catches decay a snapshot hides. Normalize by license utilization (active users ÷ seats sold) — a "big" account run by 3 power users with dormant seats is at-risk, not healthy. Score breadth + depth: ~10 features at moderate depth retains better than 2 used expertly.
- **Thresholds are per-segment.** SMB, mid-market, and enterprise have different "healthy" shapes — one global red line mislabels both ends. Build a score equation (or threshold set) per segment; consider peer-relative ranking within segment, not just absolute cutoffs.
- **Split the single number** (TSIA). A unified score hides that a customer can be highly engaged yet failing to realise value. Where it pays off, run separate churn-risk, expansion-fit, and outcome-realisation reads rather than one blended colour.

## Traps

- **CSM-sentiment weighting drags accuracy down** — optimism bias correlates with *rising* churn (TSIA). If you include manual override, track override frequency and accuracy against actual renewals; don't let gut feel silently inflate green.
- **Green-but-churned** is core's headline failure — almost always a sponsor/signal change the model never ingested. Feed reorg, champion exit, and exec-engagement decay in as signals, or accept the dashboard will miss them.
- Validate every quarter: of accounts that churned, what % were red within 60 days prior? Of reds, what % actually renewed (false positives)? Re-weight, lock, run a quarter, backtest again. Only ~22% of orgs use predictive/ML scoring — a disciplined rule-based loop beats most of the field.

Go deeper: TSIA, "Customer Health Scoring: The Shift Toward Predictive Models"; Gainsight, "Choosing your Customer Health Score model."
