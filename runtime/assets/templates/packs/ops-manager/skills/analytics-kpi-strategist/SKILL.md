---
name: analytics-kpi-strategist
description: Pick what to measure — controllable input metrics, paired guardrails, and targets that aren't sandbagged.
parent: ops-core
metadata: {"player-one":{"emoji":"📋","always":false}}
disable-model-invocation: true
---

# Picking what to measure

The hard part isn't listing metrics. It's finding the *controllable input metrics* — the few activities a team can directly move this week that actually drag the output behind them. Output metrics (revenue, MRR, DAU, churn, NPS) are a scoreboard: report them, don't task on them. You can't run an experiment on revenue.

## Finding the right input metric (it takes iteration)
You will pick wrong input metrics first. Amazon treats input-metric selection as repeated trial and error, not a one-time workshop. Three discovery moves that work:
- **Decompose, don't aggregate.** When someone names a number, ask how it's computed and track the *parts*. A combined metric hides which lever moved. Pinterest's "WARC" (repins + clicks merged) created false rigor — experiments traded repins for clicks and the blended number still rose, so nobody noticed they were optimizing the wrong behavior.
- **Investigate positive variation.** When a metric spikes unexpectedly, find why and try to reproduce it. If repeatable, it's a real input metric.
- **Failure → new metric.** After a blowup, ask "what could we have tracked to see this coming?" That's the next input metric.

**Kill rule:** if you keep driving an input metric and the output stops responding, the input is wrong — discard it. A correct input metric earns its place by visibly pulling the output.

## Leading is not enough — it must be controllable
Most "leading indicator" advice stops at *predictive*. The test that matters is *controllable*: can the team move it through their own actions this quarter? Web traffic predicts signups but if you can't reliably move it, it's a weather report, not a lever. Demote uncontrollable leading indicators to context.

## Pair every target with a guardrail (or it gets gamed)
When a measure becomes a target it stops being a good measure (Goodhart). Worse: people start treating the metric *as* the strategy even after incentives are removed (surrogation). The defense is structural, not motivational — pair each KPI with a counter-metric that captures the foreseeable harm:
- Average Handle Time ↓ → pair with First Contact Resolution + Customer Effort (else agents deflect and close early).
- Activation/signups ↑ → pair with week-4 retention (else you buy junk users).
- Ad revenue/user ↑ → pair with engagement + retention (LinkedIn-style erosion is invisible in the revenue line).
Output metrics hide rot: a B2B account looks retained on MRR for a year while usage quietly dies, then churns when recovery is impossible. Watch the *input* (usage), not just the receipt (revenue).

## Targets: the failure is sandbagging, not aiming high
A target you hit at 100% every time is a tell you set it too low. Healthy stretch lands ~60–70% attainment; consistent 1.0 = sandbagging. Detection: compare the committed growth rate to the key result's own historical quarterly growth — if they're nearly identical, the team isn't pushing. Root cause is almost always **comp tied to the target** — decouple OKRs from bonuses or every number gets lowballed.
Setting a target with no history: anchor to current benchmarks (2025 private B2B SaaS median revenue growth fell to ~28%, upper quartile ~65% — down sharply YoY, so stale benchmarks over-aim), then build pipeline math *backward* from the number and sanity-check team capacity and data quality before committing.

## Keep the set small, but not too small
One North Star deceives — it captures one dimension while others rot. Track a small constellation across retention, engagement, and monetization so a win in one can't silently come from a loss in another. But if everything is a KPI, nothing is.

Go deeper: Commoncog, "The Amazon Weekly Business Review" (controllable input metrics, kill rule). Brian Balfour, "Don't Let Your North Star Metric Deceive You" (constellation, WARC failure).
