---
name: seo-cro-optimiser
parent: growth-core
description: "Landing-page CRO and A/B test design — turning arriving traffic into action without fooling yourself with noise."
metadata: {"player-one": {"emoji": "📐", "always": false}}
disable-model-invocation: true
---

# Landing-page CRO & A/B test design

growth-core owns the gates, the model, and "set MDE→sample size before the test." This is the on-page craft and the test-design traps that sink real programs.

## The numbers that reset expectations

- **Win rate is ~10–20%, not 50%.** Optimizely's meta-analysis (~127k experiments, 1.1k companies): ~12% win on the primary metric. Google/Bing run 10–20%. A *new* program starts high (>50%) because the obvious fixes are still on the table, then decays — that decline is maturity, not failure. A sustained rate **below ~20% means weak hypotheses**, not bad luck. Above ~30% usually means you're under-powered and calling noise.
- **~31% of your "winners" are false positives** under a standard 95%/80% setup once real win density is ~10%. Treat every win as provisional until a holdback or re-test confirms it.
- **Median real winner is small (~+2–4%).** Chasing only "double conversion" ideas starves tempo; compounding many small validated wins is the game.

## Test design — where programs actually break

- **Peeking is the silent killer.** Eyeballing a fixed-horizon test and stopping when it crosses 95% drives true false-positive rate to 20–30% (5–7 peeks ~doubles it). Two clean ways out: (a) commit to the pre-computed sample/duration and don't look, or (b) use a **sequential / always-valid method** (Optimizely Stats Engine's mSPRT, GrowthBook sequential) whose p-values stay valid under continuous monitoring — that's the *correct* way to peek.
- **Run ≥1 full business cycle, floor of 7 days**, even when significance comes early — to absorb day-of-week and pay-cycle swings.
- **Novelty/primacy effect:** a variant that spikes then decays toward control is novelty, not lift. **Segment new vs returning** — if returning visitors carry the win and it fades, discount it; effects on *new* visitors are the trustworthy read. Min 2–4 weeks for high-return-rate products.
- **Don't sum business cases.** Per-test ROI estimates can't be added (overlapping traffic, interaction effects) — combined totals are always inflated. Flat and losing tests still pay: a prevented bad ship and a recorded learning are program value.

## Prioritise with PXL, not gut ICE

For page tests, ICE's 1–10 scores swing with whoever's in the room. **PXL (Speero/CXL)** replaces them with ~10 binary criteria — above-the-fold? on a high-traffic page? change noticeable in 5s? backed by research (heatmap/survey/analytics)? — so two people land on the same number. Cheap rule even if you keep ICE: **any idea with thin evidence drops out of the top quartile** regardless of total.

## On-page: diagnose with LIFT, fix the biggest leak

Score the page on the six LIFT levers — **value proposition** (the one that dominates), **relevance, clarity, anxiety, distraction, urgency** — and test the weakest, not a button colour.

- **Message match / ad scent is the #1 paid-bounce cause:** the headline must echo the ad/email that sent them. Fix scent before touching anything below the fold.
- **Friction and distraction:** one page, one goal — every extra CTA/nav link/field dilutes. But removing the *wrong* field can drop conversion; relabeling often beats deleting. Cut copy to ~5th–7th-grade reading level.
- **Context flips the rules:** "Secure checkout"/trust badges *help* unknown brands and can *hurt* trusted ones (reassurance reads as doubt). Long-form converts for complex/considered buys; short-form for simple/known products. There are no universal best practices — only hypotheses to test on *your* traffic.

Go deeper: Oliver Palmer, "Most of your A/B tests will fail (and that's OK)"; CXL/Speero on the PXL prioritisation framework and program net value.
