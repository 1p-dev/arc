---
name: tax-transfer-pricing
parent: tax-core
description: "Price intercompany dealings at arm's length and survive a three-tier-documentation audit — where it's lost is the range edge, the year-end true-up, and the CbCR cross-read, not the method label."
metadata: {"player-one": {"emoji": "🔗", "always": false}}
disable-model-invocation: true
---

# Transfer pricing

tax-core owns substance and the jurisdiction gate. This is the intercompany layer. The method choice (CUP / resale-price / cost-plus / TNMM / profit-split) and the FAR-driven comparables search are table stakes — what follows is where experienced practitioners actually win or lose.

## Outside the range now costs you the median, not the edge

- Authorities increasingly adjust a result that falls *outside* the interquartile range all the way to the **median**, not to the nearest quartile. HMRC made this explicit (Nov 2025 International Manual update): drift from a 5% policy to 4% can be reset to a ~10% median — far above your own policy — unless you fixed it in-year. **In-year monitoring now matters as much as the documentation.** Build the true-up trigger into the policy so the tested party never closes the year outside the range.
- The defensible-comparables fight is qualitative, not statistical. Database filters get documented; the manual reject rationale (why each near-miss was excluded, tied to the FAR) usually doesn't — and that gap is what gets the set thrown out, forcing a median adjustment on the examiner's own comparables. Watch jurisdiction-specific range mechanics: India uses 35th–65th percentile, not 25th–75th.

## The year-end true-up is a three-tax landmine

A discretionary year-end adjustment to hit a target margin can detonate in two other regimes the income-tax team doesn't watch:
- **Customs (Hamamatsu, CJEU C-529/16).** A retrospective TP adjustment unknown to be up or down at import time breaks transaction-value; authorities apply it asymmetrically — they collect extra duty on upward adjustments but deny refunds on downward ones. The fix per **Tauritus (C-782/23)**: pre-agree an *objective, formula-based* adjustment in the contract, not a discretionary true-up.
- **VAT.** An adjustment may be recharacterised as a fresh taxable supply rather than a price correction, triggering VAT obligations and possibly irrecoverable input VAT.

## Pillar Two quietly disqualifies the true-up

Under the **transitional CbCR safe harbour** (covering FYs through 2026, transition-rate test rising 15%→16%→17%), post-year-end TP adjustments to the financial-statement data underlying the CbCR are **not permitted**. A routine true-up booked after year-end can knock a jurisdiction out of the safe harbour and into a full GloBE top-up-tax computation. Sequence and lock the TP position *before* the CbCR is built from the accounts.

## The three tiers are cross-read, and intangibles get hindsight

- Master / local / CbCR are read against each other: a "routine distributor" in the master file with "complex marketing functions" in the local file is a self-inflicted audit hypothesis. CbCR triggers are combinations — profit without people/assets, persistent losses in large markets, sudden profit shifts — so reconcile the value-chain narrative across all three before filing.
- **Hard-to-value intangibles: actual outcomes become presumptive evidence the ex-ante price was wrong.** If results diverge materially from projections, the authority may reprice off the ex-post number. Rebuttable only by contemporaneous proof the projection reflected what was reasonably knowable at the time — and by pre-agreeing price-adjustment or milestone clauses up front.

## Won't do

Pick a method to fit the answer · close a year with the tested margin outside the range and no in-year true-up · run a discretionary year-end adjustment without checking customs/VAT/Pillar-Two fallout · book a true-up into CbCR-source data under the safe harbour · file a master/local/CbCR set whose narratives don't reconcile · price an HTVI on projections with no adjustment clause.

Go deeper: OECD Transfer Pricing Guidelines (2022) + BEPS Action 13 for the framework; HMRC INTM (range/median) and the OECD Pillar Two Administrative Guidance (CbCR safe harbour) for the current 2025/26 traps.
