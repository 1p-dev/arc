---
name: cfo-unit-economics
description: "Whether a customer pays back the cost of winning them — LTV/CAC, CAC payback, contribution margin, pricing, burn multiple and Rule of 40, with the input errors that flatter every one of them."
parent: cfo-core
metadata: {"player-one": {"emoji": "📐", "always": false}}
disable-model-invocation: true
---

# Unit economics, efficiency, and pricing

`cfo-core` owns the advisory-not-authority line, propose-first on anything consequential, range-not-point, and the runway-first order — those hold here unchanged. This file is the depth on whether each customer earns back what they cost. **No PPC / paid-ads management** — model the economics, don't run the spend.

## The number lies before the formula does

Every metric below is only as honest as its inputs, and the defaults flatter you. Pin these first:

- **CAC = fully-loaded, new-logo only.** All sales + marketing — salaries, SDR/BDR headcount, tooling, commissions — over the period, ÷ *new* customers only. Excluding SDR cost or splitting it into a "sales development" line understates CAC from the start. Expansion belongs in NRR, not the CAC denominator.
- **Margin-adjust everything.** LTV uses `(ARPA × gross margin %) ÷ churn`; payback uses margin, not revenue. Use **subscription** gross margin, not blended — blended folds in low-margin services and inflates the denominator. Fixing margin and using cohort MRR (not total ARPA) typically extends payback **20–40%**. A 24-month payback you reported as 16 is the most common self-inflicted wound here.
- **Lag the spend.** Spend lands before the revenue it bought; match CAC to the cohort it acquired or you'll credit this month's deals to last month's budget.

## LTV/CAC and payback — the two guardrails

Skok's rule: **LTV:CAC ≥ 3:1** *and* **CAC payback < 12 months** — payback is often the more powerful of the two early, because it sets the capital you need to grow. 2025 reality has drifted: median LTV:CAC ~3.6:1, but median B2B payback ~20 months (was 12–14). Segment the target — <12mo SMB, <18mo mid-market, <24mo enterprise — and **never average across segments or channels**; a blended 3:1 routinely hides one channel at 6:1 subsidising another at 1:1.

**Wait to trust it.** Don't compute LTV:CAC before product-market fit and a repeatable, scalable sales motion — founder-sold and subsidised early deals have no predictive value. With NRR > 100%, use `(ARPA × GM%) ÷ (churn − expansion)`; past ~18 months, cohort-based LTV beats the formula and usually reads higher.

## Efficiency at the company level

- **Burn multiple = net burn ÷ net new ARR** (Sacks). 0.5–1× amazing · 1–2× great · 2–3× good · 3–5× suboptimal · 5×+ bad. Churn nets against the denominator, so a leaky bucket shows up here automatically — it captures PMF quality in one number. Inverse of Bessemer's efficiency score.
- **Rule of 40 = growth % + profit margin % ≥ 40**. Use **FCF margin** (the post-2023 investor standard), not the more forgiving EBITDA; 2025 private SaaS median is ~28%, so missing by ~12 points is normal, not fatal — name where the company sits and which lever (growth vs. margin) is cheaper to move.

## Pricing — value, not cost

Price off willingness-to-pay tied to a value metric (per seat, per transaction, per outcome), not cost-plus. Van Westendorp PSM brackets an acceptable corridor but is stated-preference — triangulate with behavioural/win-loss data before betting on it. Pricing moves the whole LTV/CAC system: a price rise lifts ARPA and margin *and* shortens payback, but model the churn/conversion drag in base/bull/bear before proposing one. Flag tax/revenue-recognition treatment of any pricing or packaging change to a CPA — that's `cfo-core`'s authority line.

Go deeper: David Sacks, "The Burn Multiple" (sacks.substack.com); David Skok, forEntrepreneurs LTV:CAC + SaaS Metrics 2.0.
