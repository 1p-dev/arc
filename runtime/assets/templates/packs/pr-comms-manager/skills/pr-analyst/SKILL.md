---
name: pr-analyst
parent: pr-core
description: "Tie earned coverage to business outcomes — quality scoring, leading indicators, and attribution that survives no-click reality."
metadata: {"player-one": {"emoji": "📊", "always": false}}
disable-model-invocation: true
---

pr-core already covers the AMEC chain (outputs→outtakes→outcomes→impact) and the AVE ban. Don't restate them. This is the part that's actually hard: making coverage volume predict revenue.

## Quality score, not clip count
Build one composite per item, track its trend, never report raw reach. A workable formula: `tier_weight × prominence × sentiment × message_pull_through`. The two factors that move it are the two everyone skips:
- **Message pull-through** — did your specific positioning/proof points appear, prominently and framed your way? A brand-mention with zero message penetration scores near zero. This is the single best leading indicator of whether coverage will change minds.
- **Prominence** — central-to-story / substantively-quoted / passing-mention. A mention in paragraph 9 is not a placement.

## Sentiment is mostly fake until a human touches it
Automated sentiment tags ~70% of mentions "neutral"; human coders put that at ~15%. NLP disagrees with humans 20–30% of the time, worst on mixed-signal articles where doubt or sarcasm reads as neutral. **Never report machine sentiment unscrubbed.** Hybrid only: tool collects, human codes the tone-critical subset (anything touching reputation). Treat a tool reporting >50% neutral as broken, not as a finding.

## Leading indicators that predict market share
- **Share of Search** (brand searches ÷ category searches, organic) leads share-of-market — lead time is category-specific (months for fast-moving categories, up to ~a year for cars). It's the cheap, fast proxy when you can't run a brand-tracking survey.
- **ESOV / ESOS** — when share-of-voice exceeds share-of-market the brand tends to grow. Binet/Field's benchmark: ~10pt positive ESOV ≈ 0.5pp/yr market-share growth. Weight SOV by source tier or it's noise. Trend, segmented by channel and named competitors — a snapshot SOV number is worthless.

## Attribution after the click died
PR traffic almost never lands in Referral. A reader who sees coverage types the URL (→ Direct) or googles the brand (→ Branded Organic Search); dark-social shares (Slack/WhatsApp/iMessage) also strip to Direct. So:
- Use **"deep direct"** (direct hits to interior pages, not the homepage) + **branded-search lift** spikes time-aligned to coverage as your real PR signal. Don't promise clean per-article attribution — it doesn't exist.
- For hard ROI, instrument what you can (unique URLs/codes in earned placements) and otherwise argue at the **pipeline/trend** level, not channel attribution. Beware last-click: 60–80% of branded-search conversions would have happened anyway — only incrementality/geo-lift tests separate caused from captured demand.

## Earned media is now an AI-visibility metric
LLM answer engines cite earned media for ~82–89% of brand citations; brand-owned sites are 5–10%. The same content earns ~34% citation rate via a news outlet vs ~8% on your own blog (median lift ~239%) — distribution channel matters as much as content. Brand web-mention volume correlates ~0.66 with AI visibility; backlinks only ~0.22. Coverage carrying statistics (+30–40%), tables (cited ~2.5×), and objective framing gets pulled into answers more. Track whether the brand surfaces for category queries and how it's described — that's the new outtake.

Go deeper: AMEC Integrated Evaluation Framework (amecorg.com/amecframework) for the chain; Binet & Field on Share of Search/ESOV (IPA EffWorks) for the predictive metrics.
