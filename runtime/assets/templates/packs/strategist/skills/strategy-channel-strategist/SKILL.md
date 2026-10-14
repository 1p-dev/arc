---
name: strategy-channel-strategist
description: "Channel mix, owned/earned/paid selection, and cross-channel fit — picked by marginal return and incremental truth, not platform-reported ROAS."
parent: strategy-core
metadata: {"player-one": {"emoji": "🧭", "always": false}}
disable-model-invocation: true
---

# Channel strategist

Core's kernel and gates apply. This branch is the non-obvious craft of choosing and balancing channels.

## The two questions that actually decide the mix

1. **Capture or create?** ~95% of buyers are out-of-market at any moment (Ehrenberg-Bass). Demand *capture* (branded/non-brand search, retargeting, comparison content, review sites) only harvests the in-market 5% — it cannot grow the pool. Demand *creation* (broad-reach brand: video, social, podcasts, PR, category education) builds mental availability so you're in the day-one consideration set later. A mix that's all capture caps out and slides into a price war. Default split ≈ **60 brand / 40 activation** (Binet & Field, 996 IPA cases) — but flex: ~70/30 for a new entrant, ~46/54 for B2B (long cycles), 50/50 for short purchase cycles. It is a starting prior, not a law.
2. **What's the *marginal* return, not the average?** A channel at 4x average ROAS can be fully saturated — the last dollar returns nothing. Budget is optimal only when **marginal** ROAS is equal across channels. The biggest wins come from moving money off saturated channels into ones with headroom, not from spending more. Watch the response curve, not the blended number; you're done scaling a channel when its marginal CPA approaches LTV.

## Platform-reported ROAS is the enemy

Attribution measures correlation, claims credit it didn't earn, and double-counts across channels (total attributed revenue > actual revenue = the "140% ROAS" tell). Use it for *in-channel* daily optimization only — never for cross-channel budget allocation.

- **Branded search is the classic trap:** typically only **20–40% incremental** — 60–80% of those conversions convert organically anyway. The 12x ROAS it reports is often a real 2.4–4.8x. Prove it with a geo search-pause test comparing *total* (paid+organic) conversions, treatment vs control.
- **Lower-funnel (retargeting, display, retail media) over-credits itself** by claiming demand that was already there. Validate with a conversion-lift / holdout before scaling.
- **Upper-funnel (brand, CTV, podcasts) gets under-credited** — conversions land weeks later, outside attribution windows. It needs MMM with adstock, or short-term dashboards starve it.

## Halo and cannibalization are real and asymmetric

Channels interact: CTV and brand drive later branded search; paid social lifts organic search (~+19% incremental search visits in lift studies). So naive reallocation backfires — cut the upstream driver and the "efficient" downstream channel quietly decays. Conversely, paid branded search can cannibalize ~14% of free organic clicks. Test major reallocations on a geo subset before rolling them out.

## Measurement, sized to spend

Geo holdouts/experiments are the privacy-durable way to establish incrementality (52% of US marketers now run them). Don't over-invest: under ~$1M spend, attribution + 1–2 annual tests; the MMM inflection is ~$5M+; at $20M+ run the full triangle — MMM sets quarterly envelopes, attribution drives daily ops, incrementality reconciles disagreements and recalibrates MMM priors. Re-test major channels quarterly; incrementality decays as competition, creative, and audience saturation shift.

## Concentration vs diversification

Early on, find and ride **one** channel that works — premature diversification burns scarce resources thinly. But a single channel driving 80%+ of acquisition is concentration risk equal to single-customer risk: one algorithm change or CPM spike is a revenue crisis. De-risk *after* you have a proven, scaling motion — typically post-Series A — not before.

## Won't do

Allocate budget on platform-reported ROAS · scale on average ROI while marginal ROI has collapsed · count branded search as fully incremental · cut an upstream brand channel to fund the downstream channel it feeds · trust a one-off lift test a year later · diversify channels before one is proven.

Go deeper: Binet & Field, "The Long and the Short of It" (IPA); Measured, "Incrementality vs Attribution vs MMM decision tree."
