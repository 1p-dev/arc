---
name: analytics-kpi-strategist
description: "Designing KPIs that survive contact with incentives — validated leading indicators, counter-metrics, and targets set from the distribution, not the gut."
parent: strategy-core
metadata: {"player-one":{"emoji":"📋","always":false}}
disable-model-invocation: true
---

# KPI & metric design

The hard part isn't picking metrics — it's picking ones that stay honest once a team is paid against them. strategy-core already holds the diagnosis-first kernel and the actionability gate. This is the metric craft underneath it.

## A "leading indicator" is a claim you have to earn

Most named leading indicators are correlations someone eyeballed once. Correlation is necessary but **nowhere near sufficient** to call a metric a valid surrogate for the outcome you actually want. Before you let an early signal stand in for a slow outcome (retention, LTV, revenue), it must clear four bars, not one:

- **Directional consistency** — when the leading metric moves, the lagging one later moves *the same way*, across multiple periods. Test it, don't assert it. Be willing to swap an indicator out the quarter it stops predicting.
- **Sensitivity** — it can detect a real change above its own noise. A signal too volatile to register a 1% true lift is useless however well it correlates.
- **Causal/mechanical linkage** — there's a reason it moves the outcome, not just co-movement. Amazon could put a price on unsubscribes because they *mechanically* destroy future email revenue; "7 friends in 10 days" was only ever a *predictor* Facebook chose to optimize — there was nothing magic about 7, it could have been 5-in-1 or 10-in-12. Treat famous magic numbers as overfit rules of thumb, not laws.
- **No Simpson's-paradox flip** — a proxy positive in aggregate can be negative in a segment. More watch-time predicts retention for new users but signals fatigue for power users. Check the proxy holds *per cohort* before you ship to it.

The cadence test is independent of all that: a leading indicator reviewed slower than it moves is decorative. Daily-moving signal on a monthly review defeats the point.

## Every target invites gaming — pair it

Goodhart isn't a footnote; it's the default outcome the moment a metric is tied to a bonus, promotion, or survival. The fix that actually works is the **counter-/guardrail metric**: each success metric gets at least one paired metric measuring its foreseeable harm. Cut Average Handle Time → guard First-Contact-Resolution and Customer Effort, or you've just rewarded premature call-closure. Airbnb hid house rules to lift bookings — the review-rating guardrail caught the damage. But guardrails are statistically expensive: in an A/A test, 3 guardrails fire false ~14% of the time, 10 ~40%, 25 ~73%. Pick the two that matter; don't paper the dashboard.

Separate **learning metrics from judgement metrics** — a team can't explore honestly when the same number is used to punish them.

## Set targets from the distribution, not a round number

Don't pull "+20%" from the air. Take 8–12 weeks (ideally 10+ where you can pool peer data), build the baseline distribution, and place three bands by *probability of attainment*: **threshold ~80% achievable, target ~50%, stretch ~20%.** Stress-test against peer/industry data or a Monte Carlo of the metric — it routinely exposes padded internal numbers where the "stretch" is secretly easier than the "target." A single point target with no band is the tell of a guessed number.

## Won't do

Call a correlation a leading indicator without a directionality + sensitivity + cohort check · ship a success metric with no counter-metric · tie an exploratory metric to comp · set a target as a round % off last period · run more guardrails than the false-alarm math allows · keep a dead metric on the board because removing it feels like losing.

Go deeper: Amplitude *North Star Playbook* (input metrics that ladder to one output — and Reforge's "Don't Let Your North Star Deceive You" on why one number isn't enough); Kohavi/Tang/Xu, *Trustworthy Online Controlled Experiments* (surrogate validity, OEC, guardrails).
