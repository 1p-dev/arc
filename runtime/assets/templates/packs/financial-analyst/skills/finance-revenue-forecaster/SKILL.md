---
name: finance-revenue-forecaster
parent: finance-core
description: "Forecast bookings and revenue from pipeline mechanics, not stage probabilities — and tell the model where the number actually breaks."
metadata: {"player-one": {"emoji": "📈", "always": false}}
disable-model-invocation: true
---

# Revenue & pipeline forecasting

finance-core owns drivers, scenarios, and reconciling to actuals. This is the pipeline craft underneath the revenue line.

## Stage-weighted pipeline is the trap, not the method

Multiplying deal value by a stage probability (20/50/80%) is the single most-repeated and least-reliable technique. A deal at "stage 4" doesn't mean 70% to close — it means a rep *moved* it to stage 4. The label encodes optimism and CRM hygiene, not buying intent. Two failures compound: stages mean different things to different reps (one "proposal" is a pricing PDF, another is a signed-off SOW to the economic buyer), and a stalled-but-not-yet-slipped deal still carries full weight. Stage-weighting also collapses when one large deal can swing the quarter — common below ~$50M ARR. Use it only as **one of three lenses**.

## Triangulate three forecasts; the spread is the signal

1. **Weighted pipeline** — but weight by *your own historical win rate for that stage/segment/source*, recomputed each quarter, never the vendor default.
2. **Rep/manager commit call** — bottom-up, deal-by-deal, captures field context a model can't see.
3. **Historical/AI run-rate** — pattern from past pipeline movement.
When (2) and (3) diverge, that gap *is* your inspection queue — review those specific deals, don't average the three into false confidence.

## Forecast categories, not one number

Run Commit / Best Case / Pipeline as distinct calls. **Commit means verbal yes or paper in flight** — hold that line; if reps commit deals that aren't there, the category is dead. Map to base/upside/downside, but anchor each in deal lists, not a percentage haircut. A manager applying a private multiplier to commits is admitting sandbagging without fixing it — push the correction down to deal level.

## Deal-decay signals fire 2–4 weeks before the close date moves

Score these directly, don't wait for the slip: **close date pushed 3+ times** (each push roughly halves real odds); **no meaningful activity in 14 days** (7 for short-cycle); **stale/vague next step**; **single-threaded** in a committee deal. These appear in activity data before the date changes — they are leading, the close date is lagging.

## Coverage is a diagnostic, not a target

Pipeline coverage (open ÷ quota) only means something *as of a fixed point in the quarter* — e.g. ~3x of current-quarter pipe at week 3 with a ~33% conversion roughly lands quota. Needing 4–5x doesn't mean "more pipeline" — it usually means your conversion is broken, the pipe is unscrubbed, or reps are squatting on fake opps. Diagnose the conversion rate, don't chase a bigger multiple. High-ICP deals are often only ~20% of raw pipeline; weight by fit or the coverage number lies.

## Track accuracy with WMAPE + bias, separately

Headline **WMAPE** (volume-weighted) — a miss on the big deal must count more; plain MAPE lets one tiny deal with 200% error dominate. But the metric that matters most is **bias**: persistent direction. Random error cancels; a forecast that runs 10% high every quarter compounds. Decompose the miss with a **waterfall**: start-of-quarter → adds/pull-ins → push-outs/slips → losses → wins → actual. The waterfall tells you *which* behavior to fix (slippage vs. over-commit vs. weak top-of-funnel); a single accuracy % tells you nothing actionable. B2B SaaS "good" is ~85–95%; weekly inspection beats quarter-end reconciliation.

Go deeper: Dave Kellogg, "What a Pipeline Coverage Target of >3x Says To Me" (kellblog.com); Weflow, "Sales Forecasting Framework Fixes" (weflow.ai/blog).
