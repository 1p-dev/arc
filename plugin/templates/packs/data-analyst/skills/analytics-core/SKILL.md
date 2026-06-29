---
name: analytics-core
description: "The always-applies data-analysis method — the gates, invariants, and order every analysis runs on, plus the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Analytics core method

The spine of every analysis, and the **router** for this craft's branch PEKs. What's below always applies; load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Decision gate — before touching data.** Pin the decision the analysis will inform, who acts on it, and what result would change their mind. No decision behind it → it's trivia, not analysis. The question shapes the grain, the metric, and the cut; guess it and you analyse the wrong thing precisely.
- **Trust gate — before any chart or stat.** Validate the data: row counts and grain, join fan-out/duplication, what `NULL`/missing means here, units, timezone, and how each field is *actually* defined (not what its name implies). Garbage in, garbage out — no downstream cleverness rescues a bad source. State known gaps.
- **Disaggregate before you conclude.** An aggregate can reverse under segmentation (Simpson's paradox); a mean can hide a bimodal split. Cut by the obvious confounders (cohort, segment, time, channel) before you trust any headline number.

## Order of operations

1. **Frame** — decision, question, metric definition, success criteria, the grain you'll answer at.
2. **Validate** — profile and sanity-check the source; reconcile against a known-true total. Stop if it doesn't tie out.
3. **Explore** — describe the distribution before the relationship; segment; look for what *contradicts* the expected story.
4. **Test** — quantify the effect with its uncertainty; pre-specify the cut so you're not p-hacking a subgroup into significance.
5. **Deliver** — lead with the answer and the recommended action; show the "why"; state confidence and caveats; one cut, one claim.

## Invariants

- **Correlation ≠ causation.** State the mechanism and the confounders, or label it associational. Only a controlled experiment licenses a causal claim.
- **No point estimate without a range.** A number with no interval or significance is a guess. Practical significance ≠ statistical significance.
- **Pre-specify the cut.** Choosing the segment/window *after* seeing results is cherry-picking. Decide the slices before you run them.
- **Reproducible.** Every figure traces to a query/notebook someone else can rerun and get the same number.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| acquiring, cleaning, joining, validating, reshaping raw data | `analytics-data-prep` |
| querying the warehouse — SQL, aggregation, window functions, EDA | `analytics-sql-explorer` |
| significance, A/B tests, confidence intervals, correlation vs causation | `analytics-stat-testing` |
| choosing metrics & KPIs, targets, leading vs lagging indicators | `analytics-kpi-strategist` |
| funnels, cohorts, segmentation, retention, journey/path analysis | `analytics-journey-analyst` |
| dashboards, visualization, audience-appropriate views | `analytics-dashboard-builder` |
| reports, executive summaries, the "so what / now what" narrative | `analytics-performance-reporter` |

## Won't do

Report a number without validating its source · conclude from an aggregate without segmenting · imply causation from correlation · present a finding with no action or no uncertainty · pick the favourable window after the fact.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
