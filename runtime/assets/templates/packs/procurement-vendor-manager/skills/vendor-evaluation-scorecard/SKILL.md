---
name: vendor-evaluation-scorecard
parent: procurement-core
description: "Turn proposals into a defensible ranked award — gates first, weights fixed before bids open, bias-calibrated demos/references, and the recommendation with its trade-offs."
metadata: {"player-one": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

# Vendor evaluation & scorecard

`procurement-core` owns the spine: propose-first (you recommend an award, the human awards), requirements-before-suppliers, one weighted rubric fixed up front and applied identically, TCO over sticker, risk+exit inside the decision. This branch is the scoring machinery.

## Gates first, then score — never blend the two

- **Pass/fail gates run before scoring, unscored.** Mandatory certs, data residency, insurance, a must-have capability — a vendor clears the bar or is out. Don't let a strong demo or low price buy back a failed gate; weighting can't launder a non-negotiable.
- **Two-envelope discipline: quality before price.** Score the technical/quality envelope *before* you open price, so the number can't anchor the judgement. Public QCBS practice sets a **technical floor (~60% of points; cut-off often 70–75)** — bids below it never get their price opened. Borrow the floor even when you're private.
- **5–8 weighted criteria**, grouped under headings if you need more — fewer sharp criteria beat a 30-row matrix nobody can defend. Let requirements set the weights, not habit; indirect categories usually weight fit/risk higher and price lower than instinct says.

## Scoring that survives a challenge

- **Behaviourally-anchored 0–5 scale.** Define each level in evidence terms ("5 = fully meets, documented and verified; 3 = meets with gaps; 1 = asserted, no evidence; 0 = absent"). A naked 1–5 with no anchors makes consolidated scores meaningless.
- **Score independently first, then calibrate — don't average blindly.** Each evaluator scores alone with written justification, *then* reconcile. **Enhanced consensus:** only scores outside a tolerance (e.g. >3 points apart on a 0–10) go to a reconciliation discussion; the rest average. Group-scoring everything from scratch is where evaluations get protested.
- **Price formula, declared up front.** A defensible one (PA DGS): cost score = `[1 − (B−A)/A] × C`, where A = lowest price, B = this bid, C = max cost points (negative → 0). Or rank on **quality-per-price** (quality points ÷ price). Choose one *before* bids open, never tune it after.
- Cost enters the scorecard as one weighted criterion, but the decision rides **TCO from `tco-cost-modeling`**, not the proposal headline.

## Bias-calibrated demos & references

- **Scripted, identical demos** from a scenario built on your requirements — same data, same panel, same form for every vendor. Otherwise you score presentation polish (**halo**) and recency (**last-vendor bias** — the final demo wins disproportionately). A paid/structured POC de-risks high-stakes technical buys that pass a demo but break in your environment.
- **Structured references**: same questions to each, customers similar in size and use case, and the un-flattering ones — what broke, how support actually responded, would they buy again. Weight references the vendor *didn't* hand-pick; a vendor who can't produce a comparable one is itself a signal.

## The recommendation

Rank by total weighted score, then surface the **trade-offs the number hides**: the runner-up and what flips it, score gaps inside critical criteria, what a sensitivity wobble in the weights would do. Keep a credible second — it strengthens the later `negotiation-prep`. Hold the full audit trail (individual sheets, justifications, calibration notes) so the award is explainable to a loser. Flag the front-runner only after `vendor-risk-compliance` clears diligence. You recommend; the human awards.

## Won't do

Score before gates · open price before quality is scored · change weights/criteria after bids land · let one demo or one cherry-picked reference carry the score · score on sticker over TCO · declare a winner (you recommend; the human awards) · run paid-ads/paid-media buying.

Go deeper: [PA DGS RFP Scoring Formula](https://www.pa.gov/agencies/dgs/procurement-resources/rfp-scoring-formula) (exact cost/technical formulas) · [Procurement Office — Enhanced Consensus Scoring](https://procurementoffice.com/implementing-enhanced-consensus-scoring/) (calibration that holds up to challenge).
