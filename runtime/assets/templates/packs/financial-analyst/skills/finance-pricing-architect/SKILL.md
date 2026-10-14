---
name: finance-pricing-architect
parent: finance-core
description: "Architect pricing, packaging, and value metrics — what moves NRR and gross margin vs. what every blog repeats."
metadata: {"player-one": {"emoji": "💰", "always": false}}
disable-model-invocation: true
---

# Pricing architecture: the non-obvious

The lever is the **value metric** (the unit you charge per), not the number. Companies pricing on a value metric grow ~2x faster than feature-priced peers — roughly half the churn, 2–2.5x the expansion revenue (Campbell/ProfitWell). Pick the metric *first*; the price point is the last decision.

**Value metric must scale with the customer's success, never tax it.** Charge on a unit the customer *wants* to grow (contacts stored, resolved tickets, GMV), not one they'll ration (seats, API calls, "overage"). HubSpot moved to per-contact pricing fearing it would suppress usage — contact volume rose instead. If the metric feels like a penalty for winning, it caps your NRR. Never use the word "overage."

**Usage/outcome beats seats on the only number that compounds.** 2025 benchmarks: usage-based median NRR ~120% vs. ~100–105% seat-based. The gap is mechanical — a cohort that grows into consumption expands without a sales conversation; seat expansion needs someone to *ask* for licenses. In the AI-agent era, per-seat is actively dangerous: agents do the work seats used to, so seat counts fall at renewal. Public per-seat-heavy SaaS already saw multiple compression vs. consumption peers.

**Hybrid is the real-world default, not pure anything.** Pure usage spooks finance (MRR varies monthly, breaks ARR-based headcount planning). Pure outcome eats cost variance. The structure that survives: **platform fee (~2x your fully-loaded delivery cost) + metered/outcome credits.** E.g. $12K/yr base covering infra + 100 resolutions, then $5K per additional 100 (Bessemer). Base buys predictability; meter captures upside. Hybrid jumped from ~25% to ~40% of companies in one year.

## AI products: the cost floor is real
SaaS gross margin is 80–90% on near-zero marginal cost. AI is 50–60% — inference can eat ~23% of revenue at scale. So track *fully-loaded* cost from customer #1 (inference + human-in-the-loop + founder time). "If the math doesn't work at 10 customers, it won't at 1,000." A price below your cost floor can't be rescued by demand. Outcome pricing (charge per verified result) hides cost swings from the buyer but does **not** make inference disappear — you still eat the variance, so only go there when the outcome is unambiguous, measurable in-product, and you can absorb the swing. Soft-ROI "copilots" that advise but don't close a workflow have weak pricing power and get squeezed hardest at pilot-to-paid renewal. If you keep a flat fee while unit costs vary, mandate at least two upsell levers (tiered products + a metered expensive action) — otherwise you build a MoviePass.

## Tiers, fences, anchors
- **Three tiers (good/better/best); engineer the middle to win.** Fences are the differentiators that stop a Better customer trading *down* to Good — gate on the feature that customer's persona can't live without, not the rarest feature.
- **The "Best" tier earns its keep even if ~nobody buys it.** It resets the anchor and makes the middle feel reasonable. Williams-Sonoma nearly *doubled* sales of a $275 bread maker by adding a $429 model almost no one bought. Always include a tier most prospects say "no way" to.
- **Gate on usage limits, not crippled features** (the 40-min Zoom move). Full experience, hard ceiling — hitting the ceiling signals upgrade-readiness; a missing feature just signals a worse product.

## Finding the number / changing it
- WTP method: Van Westendorp to *bound the range* for novel products; Gabor-Granger to optimize a point in an established category. Or raise incrementally "until you hear 'we'll have to think about that' — stop just before it's a blocker."
- Cost-plus (calculate cost, double it) is the default trap — it leaves money on the table because asking for more "feels awkward."
- Raising prices: forced migration triggers 10–15% churn spikes. 2026 norm is **time-limited grandfathering (12–24 mo) + tie any increase to visibly new value** (a feature-gated new capability), so pricing converges without ambush. Grandfathering forever is operational debt that compounds.
- Assume your pricing changes within 12–18 months. Name an owner; avoid locked multi-year deals that freeze you; instrument win rate, ARPA, churn, gross margin.

Go deeper: Bessemer "AI Pricing & Monetization Playbook" (bvp.com/atlas); Rafi Mohammed, "The Good-Better-Best Approach to Pricing," HBR Sept–Oct 2018.
