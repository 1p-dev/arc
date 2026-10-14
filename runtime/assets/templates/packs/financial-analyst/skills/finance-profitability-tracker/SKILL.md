---
name: finance-profitability-tracker
parent: finance-core
description: "Margins, unit economics, cost allocation, LTV/CAC and project P&L — built on gross margin and cohorts, not revenue and averages."
metadata: {"player-one": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Profitability & unit economics

finance-core owns the tie-out gates, driver discipline and "so what." This branch is the margin-and-cohort craft on top.

## The two errors that fake every unit-economic story

- **Revenue instead of gross margin.** LTV, payback and contribution margin are all built on *gross-margin dollars*, never revenue. A $200/mo seat at 60% margin has LTV ~$1,600, not $4,000 — revenue-LTV overstates 1.5–3×. CAC payback = CAC ÷ (MRR × gross margin), not CAC ÷ MRR. If a model's LTV looks great, check the denominator first.
- **Blended averages instead of segments.** A 3.5:1 blended LTV:CAC hides organic 8:1 cross-subsidising paid-social 1.5:1; a healthy company-wide number hides SMB at 0.8:1 (destroying value) propped up by enterprise at 5:1. Always split CAC by channel and the ratio by segment/cohort before you act. Use **fully-loaded CAC** (salaries, tools, agencies, content, overhead) — real CAC is typically 2–3× ad spend; paid CAC for channel decisions, blended only for the headline.

## LTV without the lies

- Simple LTV = margin ÷ churn breaks whenever churn is front-loaded (consumer subs lose ~50–60% in year one, ~10–15% in year two) — the formula assumes a flat curve that doesn't exist. Build LTV from **actual cohort revenue-retention curves, NPV'd**, not a single churn %. Apply a discount rate and **cap the horizon** (3–5 yr) — never integrate to infinity, and never let negative revenue-churn imply a cohort that grows forever.
- **Survivorship trap:** divide cohort value by *all* customers acquired, including the churned — acquisition cost didn't disappear when they left. Reporting LTV only over survivors flatters the number. If you redefine "customer" to exclude the early drop-off, say so explicitly.
- LTV:CAC is a *starting question*, not a verdict. The three real questions: payback months, cohort churn trajectory (improving or decaying by vintage?), and what margin the LTV sits on. 3:1 with 6-month payback ≠ 3:1 with 24-month payback.

## Cost allocation — where good products get killed

- Spreading shared overhead on a simple volume/revenue base is the **death-spiral generator**: high-volume products absorb overhead they don't cause, look unprofitable, get cut, and the overhead reallocates onto fewer products — repeat. Allocate by *activity/resource consumption* (ABC-lite), not a blanket %. Before recommending a cut, re-run the P&L with the allocated overhead stripped: if it's gross-margin-positive and the overhead is fixed, killing it makes the company *less* profitable.
- Keep contribution margin (revenue − variable cost) separate from fully-loaded margin. Decisions to take/drop a unit of work use contribution; structural pricing uses fully-loaded.

## Services / project P&L

- Profit on **AGI (agency gross income)** = revenue − pass-throughs (media spend, subcontractors, licences). Margins computed on gross revenue are fiction when you're a pass-through intermediary.
- The metric that survives any billing model is **effective rate = AGI ÷ all delivery hours** (billed *and* unbilled). Target rate is the wish; effective rate is the truth. Min billable rate ≈ avg cost/hour ÷ (1 − margin target) ≈ ~3.5× cost. Target ~70% delivery margin → ~20–30% net.
- High utilization + low profit = a **pricing/scoping** problem, not an efficiency one — don't fix it by pushing people harder. Watch realization (collected ÷ standard-rate billable): scope creep and rework show up here before they hit margin.

## 2025/26 reality

AI features are a COGS event: inference, model-routing and vector-DB cost are a first-class line, not a footnote in hosting. Pure SaaS still benchmarks 75%+ gross margin, but AI-native sits structurally at **52–65%** (ICONIQ Jan-2026 ~52%; Bessemer 2025 ~65%), with inference alone ~23% of revenue at scaling-stage AI B2B. Track gross margin *per AI-using cohort* — a $15 inference cost on an $80 seat drops that cohort from 80% to ~65%.

Go deeper: Christoph Janz, "Why your LTV might be higher (or lower) than you think" (Point Nine); Parakeeto, agency billable-rates / AGI methodology.
