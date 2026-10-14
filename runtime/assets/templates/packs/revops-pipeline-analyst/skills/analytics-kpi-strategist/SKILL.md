---
name: analytics-kpi-strategist
parent: pipeline-core
description: "Pick metrics that predict revenue, set targets from capacity not hope, and harden definitions against gaming."
metadata: {"player-one": {"emoji": "📋", "always": false}}
disable-model-invocation: true
---

# Metric selection, targets & measurement frameworks

pipeline-core owns the gates, the velocity decomposition, and the coverage-vs-3x stance. This branch is the depth: **how to choose what to measure, where to set the number, and how to keep the metric honest once a comp plan touches it.**

## Coverage targets are derived, not decreed

3x is a 1990s enterprise artifact (20% win rates, 9-month cycles). Derive it: **required coverage = 1 ÷ qualified win rate.** Close 25% → 4x; close 20% → 5x; close 50% → 2x. Then time-phase against cycle position, because pipeline that closes after the quarter doesn't count toward it:
- **Inside the current month** (advanced-stage only): ~1.3x is enough.
- **At roughly one full sales-cycle out**: the derived ratio is the goal.
- **Beyond a full cycle**: significantly less — that pipeline still has time to be built.

If your cycle is 180 days, you must measure 2-quarter coverage. Match the window to the cycle or the ratio lies.

## Targets come up from capacity, not down from the board number

Run top-down (board) and bottoms-up (capacity) in parallel and **treat the gap as a fact to close** with hiring/conversion/pipeline — don't paper over it. Capacity for a ramped rep ≈ last-period quota × trailing-4-quarter attainment (a $1M carrier at 65% is a $650K producer until proven otherwise). Ramp new reps on your *actual* cohort curve, not a flat 50%. Sanity-check with the attainment band: **60–80% of ramped reps hitting quota is healthy; <50% means quotas sit above capacity; >90% means they're soft.** (2024 reality: only ~51% of AEs hit quota, down from 66% in 2022 — quotas outran the math.)

## The metric most worth distrusting is your headline velocity

It's the single most gameable number you own, because four levers multiply into it. Reps optimize the *formula*, not the business: flood small deals, discount to compress cycles. Watch the tells:
- **Median deal size dropping while mean holds** = small-deal hunting masking decline. Always compute velocity with and without outliers.
- **Qualified-pipeline velocity ÷ total velocity** should sit ~45–55%; <40% signals a qualification breakdown, not growth.
- A real failure seen in the wild: velocity +47% while revenue −22% and CAC payback 8.2 → 14.7 months. The aggregate looked great.

## Hardening rules (so the metric survives a comp plan)

- **Stage = mood test.** If you can't write two *objective* exit criteria for a stage, it's not a stage. Stage definitions govern forecast accuracy more than any tooling you bolt on after.
- **A leading indicator is a guess until backtested.** Before you comp or coach on "demos booked" or "speed-to-lead," confirm it actually correlates with closed-won in *your* data. Most activity counts don't survive this; the validated few become your early-warning system.
- **One owner per metric, one definition.** Finance owns ARR (and it must tie to the GL); RevOps owns pipeline. When sales and marketing define "qualified" differently, the dashboard becomes political and arguments replace decisions.
- **Anything a target lands on, Goodhart will bend.** Pair every comp'd metric with a quality counter-metric (volume ↔ win-rate-by-source; cycle speed ↔ 12-month retention of fast closes) so gaming surfaces.
- **8–12 core KPIs, not 50.** Bad data + AI = confident wrong answers at scale, so fix definitions before you build dashboards.

Go deeper: kayvon.com "Pipeline Velocity Sales Metrics: Why They Lie About Growth" (the 101-team gaming teardown); Gary Smith Partnership "The Myth About 3x Pipeline Coverage" (time-phased coverage math).
