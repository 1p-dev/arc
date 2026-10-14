---
name: cfo-scenario-planning
parent: cfo-core
description: "Driver-based base/bull/bear, sensitivity matrices, and trigger-gated hiring/spend pacing — building the operating envelope, not decorating the plan with arbitrary ±10%."
metadata: {"player-one": {"emoji": "🎚️", "always": false}}
disable-model-invocation: true
---

# Scenario planning & sensitivity

cfo-core owns the spine: advisory-not-authority, propose-first, garbage-in reconciliation, and the runway-first order. This branch is the depth on what range-not-point actually requires.

## Two different tools — don't conflate them
- **Sensitivity** flexes **one driver at a time, all else held**, to find which variables move the answer. It is the *prerequisite*: you can't pick scenario drivers until you know what's sensitive. Output it as a **tornado** (bars ranked by output swing — the longest bar at top is what to worry about) or a **two-way data table** when two drivers interact (e.g. ASP × volume → EBITDA).
- **Scenarios** are *coherent stories where drivers move together* — bull isn't "every input +10%", it's a world that hangs together (faster sales → more hires → higher burn → the offsetting cash draw). Arbitrary ±X% across the board is the tell of a model nobody stress-tested.

## Build the cases
- **Anchor on 3–7 drivers**, no more — Pareto: ~20% of inputs drive ~80% of the swing. Beyond that is false precision the decision can't use. Drivers are operational (reps × quota attainment × win rate × ACV; NRR; CAC payback; gross margin), never a top-down growth %.
- **Base** = management's honest expected path. **Bull** = upside that holds together (e.g. NRR +8pts, payback −6mo). **Bear** = real stress (NRR −8pts, win rate −5pts, GM −3pts) — most founders have never modelled their own downside, and that's the case that decides survival.
- Each scenario **re-rolls runway, burn, and the Rule-of-40 / EBITDA line**. The deliverable is the runway delta across cases, not three pretty P&Ls.
- If the board only wants direction, three deterministic cases suffice. Reach for **Monte Carlo** only when the question is genuinely "probability of running out of cash" / tail risk — distributions on the swing drivers, thousands of draws. Don't dress up a directional call in confidence intervals.

## Hiring & spend pacing — the biggest controllable lever
- **Time-phase every hire.** A role approved Q1 but filled Q3 costs ~50% of annual run-rate in year one. Modelling backfills at day-one cost overstates burn and hides runway.
- **Fully-loaded, not base salary:** ~1.25–1.40× base for non-revenue roles, ~2.0–2.6× for sales (OTE + commission + ramp). Comp is typically 60–80% of OpEx, so the headcount plan *is* the burn plan.
- **Gate hires on triggers, not the calendar.** Tie each bull-case hire to a metric being hit (pipeline coverage, NRR, bookings) so spend paces *behind* revenue, not ahead of a hoped-for plan. Bear case names which roles freeze/defer first. This is the propose-first handoff: draft the gated plan, let the founder commit each release.

Land it as: which driver the answer hinges on, the runway under each case, and the trigger that flips you from base to bull or bear.

Go deeper: Ed Bodmer's tornado/spider/scenario-reporter walkthroughs (edbodmer.com); CFO Perspective, "Tornado Diagrams to Find the Risks and Opportunities of Your Plan."
