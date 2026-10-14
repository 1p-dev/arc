---
name: finance-fpa-analyst
parent: finance-core
description: "FP&A craft: driver-based plans, symmetric variance bridges, rolling forecasts, and commentary that drives a decision — the non-obvious failure modes."
metadata: {"player-one": {"emoji": "📈", "always": false}}
disable-model-invocation: true
---

# FP&A craft notes

Below is what separates real FP&A from a restated P&L. finance-core covers the accounting basics; do not repeat them.

## Variance bridges that actually explain

- A bridge that restates P&L lines as bars is useless. Format is ~5% of the value; the thinking is 95%. Each bar must name a **business driver or decision** with an owner, not a ledger line.
- **Sequence-dependent PVM is a bug, not a method.** Naive price-volume-mix attribution gives different numbers depending on whether you compute price or volume first, and flips inconsistently when you swap the two periods. A single-product toy case can yield $80/-$60 one order and $60/-$40 the other — both tie to total, both wrong. Use a **symmetric decomposition** (average across all orderings, equivalently the LMDI / Marshall-Edgeworth form) so factors are additive, sign-symmetric when periods reverse, and order-independent. If your bridge fails the period-flip test, it is biased.
- Separate **Full-Year Effect (FYE)** from **Part-Year Effect (PYE)**. FYE = a decision already fully in the run-rate (descriptive, backward-looking). PYE = not yet fully realized, still carries execution risk. Mixing them hides accountability and overstates what is "locked."
- Split every variance into **timing vs permanent** and **one-time vs recurring** before writing a word. A slipped deal reverses next period; a churn-rate step-change does not. Only the recurring/permanent piece changes the forecast.
- Don't chase immaterial bars. Investigate ~5-10% swings on major lines, ~15-20% on small ones; collapse the rest into "other." The answer is often in a conversation (a firesale, a one-off vendor credit) that no spreadsheet surfaces.

## Drivers and rolling forecasts

- **5-7 drivers, max.** Teams fail by picking too many, picking vanity metrics, or picking things they can't measure consistently. A good driver is material, intelligible to the leader who owns it, and something they can actually influence. Driver selection is not a one-time exercise — re-test which ones still move the result.
- Integrate operational and financial data in **one** model so driver changes flow straight to the statements; rebuilding assumptions by hand every cycle is why rolling forecasts die. Beyond a few hundred lines, Excel is the failure point, not the math.
- Forecast detail should match org structure: decentralized LOBs warrant detailed bottom-up models; centralized ones run leaner. More granularity than the decision needs is pure maintenance cost.

## Forecast accuracy — track bias, not just error

- **Bias ≠ accuracy.** A forecast can be accurate on average yet chronically over- or under-shoot. Track signed bias separately; target roughly ±5% at the aggregate level. Persistent one-direction bias means a broken process, not noise.
- Reasonable MAPE targets: recurring/SaaS revenue ~3-7%, variable revenue ~8-12%, quarterly revenue ≤~5%, annual ≤~8%. Top-quartile teams run ~40% lower error than median — almost entirely from data quality and update frequency, not fancier models.
- **Variance attribution rate** is the real FP&A KPI: 85-95% of significant variance traced to a named cause and owner. Unattributed variance is the work, not the leftover.

## The plan and the narrative

- Top-down vs bottom-up gap is a feature; keep the tension. Bottom-up plans hide **sandbagging** — managers pad because the number becomes their target and their bonus. When budgeting is the only time to request funds, conservatism is guaranteed. Counter it with more frequent re-forecasts so padding is repriced, not banked.
- Commentary structure that lands: **what changed → why → so what → now what → risks**, then an explicit leadership ask. Concentrate on two or three drivers; layer timeframes deliberately (MoM = movement, QTD = trajectory, YTD = is the plan still credible). Anything outside "what changed / why it matters / what do we do" gets selectively ignored by executives.
- Insight only creates value when it forces a choice: frame the real options and make the trade-off (growth vs margin, invest vs cut) explicit.

Go deeper: CFO Secrets, "Don't go chasing waterfalls" (cfosecrets.io) on bridges and FYE/PYE; FP&A Trends on driver-based forecasting pitfalls and storytelling.
