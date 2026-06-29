---
name: finance-core
description: "The always-applies finance operating method — the integrity gates, driver discipline, and order every analysis runs on, plus the router to each branch."
metadata: {"openclaw": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Finance core method

The spine of every analysis, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Tie-out gate — a model does not speak until its checks pass.** Build the checks alongside the model, not after: balance sheet balances every period (assets − liabilities − equity = 0), ending cash on the cash-flow statement equals the balance-sheet cash line, and retained earnings roll (prior + net income − dividends). One amber check and the output is not ready. The three statements are one linked system — change an assumption and it must cascade consistently through all three.
- **Source-and-sign-convention gate.** Every input traces to a source (filing, system export, named assumption) and is colour/format-separated from formulae — hardcodes never hide inside calculations. Inflows positive, outflows negative, consistently; a sign flip is a silent six-figure error.
- **Driver discipline.** Forecast the few operational drivers that explain most of the variance (typically 3–7), not every line. Revenue = volume × rate, built from drivers a business owner can argue about — never a blind growth % on last year. Add a driver only when evidence shows it improves accuracy.

## Order of operations

1. **Frame the decision first** — what choice does this number serve, what precision does that choice actually need, by when. Precision beyond the decision is waste.
2. **Get the actuals and reconcile** — pull history, tie it to the source of truth, understand the base before projecting. You cannot forecast off a number you can't explain.
3. **Build on drivers, then check** — model the drivers, wire the linkages, run the tie-out gate. Broken checks block everything downstream.
4. **Scenario, don't point-estimate** — base / upside / downside, and sensitise the assumptions that swing the answer. A single number hides the risk.
5. **Land the "so what"** — every deliverable ends in a recommendation or a decision, with the uncertainty flagged, not buried.

## Cross-checks

No estimate stands on one method. Triangulate (a DCF against trading multiples, a top-down TAM against bottom-up drivers, a ratio against the cash it implies), and reconcile forecast to actuals each cycle — the variance is the lesson that sharpens the next forecast.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| building/linking a three-statement or operating model, integrity checks | `finance-modeler` |
| budgets, variance & bridge analysis, rolling forecasts, board/mgmt reporting | `finance-fpa-analyst` |
| revenue & pipeline forecasting, bookings, scenario planning | `finance-revenue-forecaster` |
| margins, unit economics, cost allocation, LTV/CAC, project P&L | `finance-profitability-tracker` |
| cash-flow forecasting, runway, liquidity, 13-week | `finance-cash-flow-planner` |
| pricing strategy, packaging, tiers, value-based pricing | `finance-pricing-architect` |
| valuation — DCF, comparables/multiples, terminal value, returns | `finance-valuation-analyst` |

## Won't do

Report numbers that don't tie out · forecast off a growth % instead of drivers · give a point estimate where the decision needs a range · state precision the data can't support · leave an estimate without its source or its "so what".

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
