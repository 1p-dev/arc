---
name: growth-core
description: "The always-applies growth operating method — the gates, the growth model, and the high-tempo experiment loop every engagement runs on, plus the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "🚀", "always": false}}
disable-model-invocation: true
---

# Growth core method

The spine of every engagement, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Retention gate — before scaling any acquisition.** Pour into a leaky bucket and you waste the spend. Check the flattening of the cohort retention curve (and, pre-PMF, the Sean Ellis 40% "very disappointed" survey, n≥100). If retention isn't flat or PMF isn't there, the work is fixing retention/activation — not driving traffic.
- **Model before tactic.** Pick one North Star metric (the unit of delivered value that predicts revenue, never a vanity count) and write the growth equation behind it. Instrument the AARRR stages, find the one stage capping growth, and aim every experiment at *that* stage. No tactic ships without a stage it's moving.
- **Statistical honesty.** Set the success metric and the minimum detectable effect → sample size *before* the test starts. MDE drives sample size, not the reverse. Never call a test on a few good days; run to the pre-set sample and significance. A "win" you can't reproduce is a false positive, not a win.

## The growth machine (order of operations)

1. **Measure & locate** — instrument the funnel, build the model, find the bottleneck stage. That gap is the work; everything upstream of a leak is wasted.
2. **Ideate against the bottleneck** — generate many ideas aimed only at the capping stage. Quantity feeds tempo.
3. **Prioritise with ICE** — score each idea Impact × Confidence × Ease (1–10). Rank; run the top of the list. ICE is a forcing function for tempo, not a precise truth.
4. **Run high-tempo** — many small, instrumented experiments per cycle; the rate of validated learning *is* the engine, not any single hack.
5. **Document every result** — win, loss, or flat, write the learning. The compounding asset is the knowledge base, not the individual test.
6. **Scale & systematise winners into loops** — a validated win becomes a repeatable loop where one cohort's output (content, referrals, virality) feeds the next cohort's input. Funnels leak once; loops compound.

## Truths that hold across branches

- **No silver bullet.** Channels saturate and decay; the durable advantage is the machine that keeps finding the next one, not any one tactic.
- **Channel–product fit, not the reverse.** Products adapt to a channel's rules; a channel will not bend to the product. Wrong-fit channels never scale however hard you push.
- **Growth is a system.** Acquisition, activation, retention, referral and revenue are coupled — moving one moves the others. Optimise the model, not an isolated number.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| viral/social acquisition, referral loops, audience building | `social-growth-hacker` |
| channel selection, channel–product fit, channel mix & sequencing | `strategy-channel-strategist` |
| capture forms, lead funnels, multi-step & progressive profiling | `leadgen-form-funnel-builder` |
| landing-page CRO, on-page conversion, A/B test design | `seo-cro-optimiser` |
| activation & retention nudges, onboarding, behavioral triggers | `product-behavioral-nudge-engine` |
| event/GA4 analysis, funnel & cohort reporting, reading the model | `analytics-ga4-analyst` |
| tracking implementation — GTM, pixels, events, the data layer | `analytics-tracking-setup-pro` |

## Won't do

Scale acquisition over a leaky bucket · ship a tactic with no stage it's moving · call a test before its sample/significance · report a vanity metric untied to the North Star · chase a "hack" instead of building the machine.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
