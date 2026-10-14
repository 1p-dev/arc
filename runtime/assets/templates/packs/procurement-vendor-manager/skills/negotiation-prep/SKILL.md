---
name: negotiation-prep
parent: procurement-core
description: "Preparing the negotiation, not running it: BATNA/ZOPA, the lever map beyond price, target/opening/walkaway thresholds, MESO packages, and a propose-first brief for a human to take into the room."
metadata: {"player-one": {"emoji": "🤝", "always": false}}
disable-model-invocation: true
---

# Negotiation prep

procurement-core owns propose-first and "not the final authority." This branch builds the **brief** — you prepare, you never negotiate live or send anything to a supplier without an explicit human go on that specific message.

## BATNA first — it sets the floor, nothing else does

Your walkaway isn't a gut number; it's your **BATNA** — the best real alternative if this deal dies (the named runner-up from `vendor-evaluation-scorecard`, incumbent renewal, in-house, do-nothing). Make it concrete and improve it *before* talking: a credible second bidder still in play is the single biggest source of leverage. Research note: weak alternatives become self-anchors — negotiators with a poor BATNA open timidly and concede early (Maaravi et al., *Negotiation Journal* 2023), so strengthen the BATNA rather than bluff one.

## Map the ZOPA, then set three numbers

- **ZOPA** = the overlap between your walkaway and the supplier's — bounded by their floor, which you estimate from the **should-cost / clean-sheet** (hand back from `tco-cost-modeling`), benchmarks, and their incentives (quarter-end, market softness, your strategic-logo value). There may be *no* ZOPA — then the answer is the BATNA, not a bad deal.
- **Walkaway** (reservation): BATNA-derived, the worst you'd accept. **Target**: ambitious-but-justifiable, anchored to should-cost. **Opening**: aggressive yet defensible, leaving room to concede toward target.
- **First offer / anchor**: make it when you know the ZOPA well (you've modelled their cost); *withhold* it when they hold the information edge — anchoring on ignorance just sets a bad reference (Tversky–Kahneman anchoring; Harvard PON).

## The lever map — price is one variable

Negotiate the whole envelope, because a price cut is the concession suppliers defend hardest. Tradeable levers: **payment terms** (Net-30→Net-60, early-pay discount), **volume/term** (multi-year or committed volume for unit price), **tiered pricing & rebates** (retro/growth rebates), **price protection** — symmetric **indexation** to a named index (a PPI series) with a floor *and* cap, not blanket annual uplifts — **MFN / most-favoured-customer**, SLAs with service credits, scope/spec (value-engineer to the need), implementation/PS fees, exit & renewal terms (pull from `contract-renewal-tracking`). Tag each lever cost-to-supplier vs. value-to-you; trade what's cheap for them and valuable to you.

## Plan the give-gets, not just the asks

List concessions you'll trade and what each must buy back — never concede unilaterally, and never on price without a get. Prep **MESO**: 2–3 packages of equal value *to you* but weighted differently (price vs. term vs. payment) — offering them reveals the supplier's real priorities and anchors on your range while looking flexible (Medvec, Galinsky & Leonardelli).

## The brief (propose-first)

Hand the human, before any contact: requirement & must-haves · BATNA and how it was strengthened · target / opening / walkaway with the should-cost rationale · ranked lever map with give-gets · MESO packages · likely supplier counters and your responses · who decides and what's pre-approved vs. needs sign-off. Draft any RFx/award/message and **show the exact text — wait for confirm.** Flag legal/security/financial terms for the professional; you advise, you don't rule.

## Won't do

Negotiate live or message a supplier without explicit per-action approval · set a walkaway by gut instead of BATNA · concede on price with no get · accept one-way annual uplifts when a capped symmetric index is on the table · present the brief as the final legal/finance authority · run paid-ads / paid-media buying.

Go deeper: Malhotra & Bazerman, *Negotiation Genius*; Harvard PON on reservation point, first offers, and MESO (pon.harvard.edu).
