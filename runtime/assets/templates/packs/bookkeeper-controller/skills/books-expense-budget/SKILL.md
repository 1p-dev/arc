---
name: books-expense-budget
parent: books-core
description: "Budget-vs-actual that survives audit: per-account variance bands, phasing over /12, fixed/variable within relevant range, one-time vs run-rate."
metadata: {"player-one": {"emoji": "💸", "always": false}}
disable-model-invocation: true
---

# Expense & budget control

books-core owns materiality and substantiation generally. This is the spend-analysis craft — the parts that go wrong quietly.

## A flat variance % is the amateur tell

- Don't apply one threshold to every line. Volatile accounts (marketing, revenue-linked spend) need **wide** bands; stable accounts (payroll, rent, accruals) need **tight** ones — a 2% drift in accrued liabilities is a bigger signal than a 15% swing in marketing.
- Gate on **percentage AND a dollar floor together**: e.g. flag only when >7% *and* >$10–25k. Either alone drowns you — % alone fires on tiny accounts, $ alone fires on big ones. This is what kills alert fatigue while still catching real misclassification and early fraud.
- Calibrate bands from history: which variances actually drew the auditor's question last cycle? Tighten those accounts before year-end, not after.

## Most "variances" are artefacts, not overspend — rule these out first

- **Phasing, not annual/12.** The #1 false positive: a lumpy cost (annual insurance, audit fees, a seasonal campaign) spread evenly across the budget. Phase the budget to *when the expense actually lands* or every off-month shows a phantom variance.
- **Basis mismatch.** Budget on cash but actuals on accrual (or vice versa) makes every number meaningless — common with prepaids, deferred revenue, and upfront-collected service fees.
- **Account-mapping drift.** Budgeted "Professional Services," bookkeeper coded it "Consulting" → looks massively under on one, over on the other, both false. Reconcile the *mapping* before explaining the *number*.

## Fixed/variable holds only inside the relevant range

- "Fixed" is fixed only within a band of activity. Rent, headcount-tier tooling, and warehouse space are **step costs** — flat until volume crosses a threshold, then they jump. Tag semi-variable/step costs as such; don't model them flat into a range they won't survive.
- Without a clean fixed/variable split you can't compute contribution margin, so a misclassified step cost corrupts unit economics, not just the budget line.

## One-time vs recurring decides the forecast, not the month

- A variance isn't explained until: **driver → source doc → calc → control evidence → one-time-or-recurring → action.** "Marketing over 12%" is nothing; "$40k one-off conference sponsorship, PO #..., won't recur" is closed.
- Recurring overage compounds into next year's **run-rate**; a one-off must be stripped before you annualise. Fold a non-recurring cost into run-rate and you've baked a permanent error into the plan — the same add-back discipline a QoE buyer applies.

## SaaS is where recurring spend rots

- Audit **before the renewal/cancellation window**, not "quarterly" in the abstract — ~89% of software contracts auto-renew with a 30–90 day cancel notice; miss it and you're locked for another term.
- Reality check: ~30% of SaaS spend is waste, only ~54% of licences are actively used, and per-employee spend (~$4.8k/yr) keeps climbing. Shadow-IT card purchases bypass procurement — reconcile card statements against the approved app list, not just the AP ledger.

## Won't do

Won't apply one variance % across all accounts · won't report a number before ruling out phasing, basis, and mapping · won't model a step cost as flat past its range · won't fold a one-off into run-rate · won't let a SaaS renewal pass un-reviewed.

Go deeper: Forbes Finance Council, "Building Flux And Variance Thresholds That Actually Work" (2025); Zylo 2025 SaaS Management Index (waste / per-employee benchmarks).
