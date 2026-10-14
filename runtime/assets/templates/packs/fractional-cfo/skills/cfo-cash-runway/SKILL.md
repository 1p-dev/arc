---
name: cfo-cash-runway
description: "The 13-week direct cash forecast, runway, gross/net burn, and working-capital levers — the liquidity craft that runs underneath every CFO engagement."
parent: cfo-core
metadata: {"player-one": {"emoji": "💧", "always": false}}
disable-model-invocation: true
---

# 13-week cash, runway & working capital

`cfo-core` owns the gates — advisory-not-authority, propose-first, garbage-in (reconcile to bank first), range-not-point, and runway-first order. This branch is the liquidity engine those gates sit on; don't re-derive them.

## The 13-week is direct, not indirect — and that's the whole point

A 13-week forecast (one quarter, the treasury standard) is built **direct**: actual expected receipts minus disbursements, week by week — `opening cash + receipts − disbursements = closing cash`. Never roll the P&L forward; accrual revenue is not cash. The structure is the **certainty cliff**: weeks 1–4 come off the AR/AP ledger and bank (high confidence); weeks 5–13 ride sales/purchase assumptions. Be explicit about where the cliff is — with 4-week terms, week-13 receipts depend on week-9 sales you haven't made yet.

- **The megaphone.** Cash moves bigger than profit, often by an order of magnitude — a $5M/$500K-EBIT business pushes ~$190k/wk gross to net ~$10k/wk profit (≈19:1). A small settlement-timing slip cascades fast. Growth and profit both kill on cash they didn't forecast.
- **Roll forward weekly, three directions:** actual-vs-forecast (last week), refreshed 13-week, and variance (this forecast vs. last). **Actualize ruthlessly** — when a customer pays $20 early, *delete* it from the future week or you double-count. Most "wrong" forecasts are actualization failures at scale, not bad assumptions.
- Bucket receipts (collections by cohort/large-customer) and disbursements (payroll, AP, taxes, debt service, rent) as named rows, each with its own confidence and refresh cadence. Payroll and tax remittances are the disbursements that don't slip — model them to the day.

## Burn & runway — define the term before you quote it

- **Gross burn** = total cash out/mo. **Net burn** = gross − cash revenue collected. **Runway = cash ÷ net burn** (trailing 3-mo, not the lucky month). The single most common founder error: quoting burn without saying which — at $120k gross / $80k revenue, net is $40k and runway is **2.5× longer** than implied.
- **Default alive vs. default dead** (Graham): on current spend and growth, do you reach profitability before cash runs out? Compute it — half of founders can't answer. It reframes every spend ask.
- 2025/26 benchmarks: pre-Series-A SaaS median net burn ~$175k/mo, Series A ~$450k/mo (Kruze). Round gaps stretched toward ~700 days, so the old "12–18 months" target is now **24–30 months** of runway. When runway dips under ~6 months, the forecast goes weekly and the agenda shifts from optimize to survive.

## Working capital is the free funding round

Self-funded liquidity lives in the **cash conversion cycle: CCC = DIO + DSO − DPO**. Shortening it pulls cash forward without raising. Highest-ROI lever is usually **DSO** (invoice same-day, deposits, milestone billing, autopay, dunning) — it's actionable and carries no relationship risk. Stretching **DPO** works but paying suppliers late is borrowing against goodwill; negotiate terms, don't just delay. Watch counterparty/bank risk too — post-SVB, sweep above FDIC limits and don't park all runway in one bank.

Land it as `cfo-core` requires: base/bull/bear on the swing drivers (collection timing, a slipped close, a delayed raise), the lowest-cash week called out, and any consequential move — drawing a line, delaying a payment, a collections push — drafted for a human to approve. Flag a CPA/tax pro the moment timing turns on tax remittance or revenue recognition; never PPC/paid-ads as a "growth" lever.

Go deeper: CFO Secrets, "13 Week Cashflow Forecasts" (cfosecrets.io); Paul Graham, "Default Alive or Default Dead?" (paulgraham.com/aord.html).
