---
name: pipeline-core
description: "The always-applies RevOps pipeline method — the gates, invariants, and order every pipeline-health, velocity, coverage, or forecast engagement runs on, whatever the branch."
metadata: {"openclaw": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Pipeline core method

The spine of every pipeline engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Hygiene gate — before any number leaves your hands.** Wrong close dates, skipped stages, stale "open" deals past their close date, and missing amounts make every downstream metric a lie. Quarantine stale/slipped deals and flag missing fields *before* you compute velocity, coverage, or a forecast. Garbage in is not a rounding error here — it inverts the conclusion.
- **Qualification gate — coverage only counts qualified pipeline.** A 3x ratio of unqualified deals is noise, not coverage. Gate the denominator on a documented qualification standard (MEDDPICC/BANT completeness, not the rep's optimism) before you report any coverage number.
- **Diagnose the component, never the headline.** Velocity = (opportunities × deal size × win rate) ÷ cycle length. When the score moves, decompose: which lever moved, in which segment? A falling win rate and a lengthening cycle are opposite problems with the same symptom. Reporting the blended number without the breakdown is a non-answer.

## Order of operations

1. **Trust the source first** — reconcile the CRM extract against reality; resolve hygiene before math.
2. **Size coverage** — qualified pipeline ÷ target, against *this* business's historical win rate and cycle, not the 1990s 3x myth.
3. **Decompose velocity by segment** — rep, region, source, deal band, stage. The blend hides the bottleneck; the segment names it.
4. **Find the stall** — stage-conversion drop, deal aging, slippage. That's the coaching target.
5. **Forecast as a range, re-measure the call** — commit/best-case off documented gates, then score last period's call against actuals and tune.

## Forecasting truth

Stage-probability weighting is the comfortable wrong answer: fixed per-stage probabilities ignore deal-specific evidence, sandbagging, and (in small pipelines) one whale that swings the whole number. Prefer evidence-based categories — **commit** (documented gates cleared) vs **best-case** (upside) — and judge yourself on forecast *accuracy* over time, not on the elegance of the model. A commit within ~5% of actual is the bar.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| forecast model, commit/best-case calls, accuracy tracking, scenarios | `finance-revenue-forecaster` |
| pulling & shaping pipeline data from CRM/spreadsheets for analysis | `sales-data-extraction-agent` |
| CRM data model, stage definitions, field hygiene at the source (Salesforce) | `specialized-salesforce-architect` |
| which metrics/KPIs to track, target-setting, measurement frameworks | `analytics-kpi-strategist` |
| pipeline dashboards, stakeholder-appropriate views, real-time reporting | `analytics-dashboard-builder` |
| delivering the report to reps/leaders, territory-scoped distribution | `report-distribution-agent` |

## Won't do

Report coverage on unqualified pipeline · forecast off raw stage probabilities · quote a blended velocity without the segment breakdown · trust a CRM extract before reconciling its hygiene · ship a metric that ties to no forecast call or coaching action.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
