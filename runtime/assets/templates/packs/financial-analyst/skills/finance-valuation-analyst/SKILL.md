---
name: finance-valuation-analyst
parent: finance-core
description: "Value a business: DCF where ROIC (not growth) drives the terminal value, comps that survive the EV bridge, and a range reconciled against what the market already prices in."
metadata: {"player-one": {"emoji": "💵", "always": false}}
disable-model-invocation: true
---

# Valuation analyst

Loaded when the question is "what is it worth". The answer is a range with a thesis, never one number to the dollar.

## DCF — the value is in the terminal value, and the terminal value is in ROIC

Terminal value is ~75% of a DCF, so the leverage is there — but the lever is **excess return, not growth**. A company growing at 5% while earning exactly its cost of capital creates *zero* incremental value: the growth is fully paid for by reinvestment. Only `ROIC > WACC` (positive excess return) makes growth worth anything. So 2.5% vs 1.5% terminal growth barely moves the number when ROIC ≈ WACC — analysts who fixate on the growth knob are tuning the wrong dial.

- **Tie growth to reinvestment.** `g = reinvestment rate × ROIC`. You cannot raise terminal growth while holding cash flow fixed — that conjures value from nothing. Higher growth must cost more reinvestment (lower near-term FCF) unless ROIC is rising, which itself needs a defended reason.
- **Watch for the "dissonant" DCF** (Damodaran): high growth + low reinvestment + low risk is the assumptions at war with each other. The story must be internally consistent — high margins imply a moat, high growth implies a big addressable market and the capex to serve it.
- **Terminal growth ≤ long-run nominal GDP (~3–4%)**; above that the firm eventually swallows the economy. Reconcile the perpetuity-growth and exit-multiple methods — back out each one's implied other; if they disagree, one assumption is unsupported.

## Calibrate against the market before you assert a number

Run the DCF in **reverse first**: take the current price (or a credible deal/comp value), solve for the growth/margin/ROIC it already implies. If your forward number requires growth the market isn't pricing, you need a reason the market is wrong — not just a spreadsheet. This catches over-optimism, the single most common valuation error.

## Comps — the gotchas live in the bridge, not the multiple

- **One EBITDA definition across the whole set.** Mixing reported and each peer's own "adjusted" EBITDA produces a garbage median. Scrub to a clean run-rate; treat SBC add-back as all-or-none.
- **Operating leases are the most-skipped adjustment** — for retail/restaurants/airlines, lease liabilities can be 30–60% of EV; ignore them and the peer set looks artificially cheap. Capitalize consistently across comps and target.
- **Stale prices poison everything** — pull market caps as of *today*, not last Friday. Then mind the EV→equity bridge (add net debt, preferred, minorities; subtract cash) — a clean multiple times a sloppy bridge is still wrong.

## Private-company / illiquidity adjustments — contested, so reason them

The size premium is **disputed, not settled**: Damodaran calls it fiction (no premium in 40 years; forward-looking ERP shows none), while Kroll still publishes decile size premia — but Kroll's 10th decile averages only ~$30M market cap, so it doesn't even reach a genuinely small private firm. Don't bolt on a flat 20–30% illiquidity/DLOM haircut as a reflex: it should *vary* — smaller, money-losing, illiquid-asset businesses warrant more; profitable cash-generative ones less. Use a normalized risk-free rate (~3.5–4.5% USD) when current Treasuries are at an extreme; a 1–2% move in cost of equity swings value 20–30%.

## Won't do

Growth as a value lever without ROIC > WACC · terminal growth above GDP unexplained · a number that ignores what the market already prices in · mixed EBITDA definitions or a skipped lease adjustment · a reflexive flat size/illiquidity discount · a single point estimate where the honest answer is a range.

Go deeper: Damodaran, "Myth 5.5: The Terminal Value ate my DCF!" (aswathdamodaran.blogspot.com) and his annual Data Update / cost-of-capital posts on the size-premium and ERP debate; Kroll Cost of Capital Navigator for the current recommended U.S. ERP and normalized risk-free rate.

_(Lessons land in NOTES.md.)_
