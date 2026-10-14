---
name: seo-ai-search
parent: seo-core
description: "Getting cited in AI Overviews, ChatGPT, Perplexity & Gemini: the citation-vs-ranking gap, what earns mentions (off-site, not on-site), passage-level retrieval, and how to actually measure it."
metadata: {"player-one": {"emoji": "🤖", "always": false}}
disable-model-invocation: true
---

# AI / answer-engine optimisation (AEO/GEO)

seo-core owns the two-surfaces principle, fan-out, intent and the evidence loop. This is the AI-citation-specific field reality — go deep, don't repeat it.

## Ranking and citation are different problems
- Only **~38% of AI-Overview citations come from a URL in the top 10** for the query; ~31% rank 11–100, ~31% are beyond position 100 (Ahrefs, late 2025 — down from ~76% pulled straight off the SERP in mid-2025). Google is increasingly answering from *fan-out sub-query* SERPs, not your target SERP. A page-2 page can be cited; a page-1 page can be invisible. Stop equating rank with presence.
- Cited URL ≠ ranking URL: optimise the **passage**, not just the page. Retrieval is chunk-level — the model breaks docs into 50–150-word passages, embeds them, and stitches the most cosine-similar fragments. A self-contained passage that answers one sub-question under its own heading is the retrievable unit; bury the answer in a 600-word section and it loses to a competitor's tight chunk. RAG today ranks mostly on **semantic similarity, not authority** — relevance engineering, not link weight, wins the chunk.

## Mentions are earned off-site, not built on-site
- Across 75k brands, the top AI-visibility correlations are **brand web mentions (~0.66–0.71), branded anchors (~0.51–0.63), branded search volume (~0.35–0.47)** — and **YouTube mentions (~0.74) outrank everything**. Backlinks, DR (~0.27–0.33) and URL rating correlate *weakly*. Number of pages on your own site ≈ **0.19 — essentially no relationship.** You cannot publish your way to AI presence; ~82% of citations are third-party earned media.
- So the lever is **mention density across the third-party web** (review sites, comparisons, YouTube, Reddit, forums, trade press, Wikipedia/Wikidata entity), not more owned pages. AI Mode leans on established brand signals hardest; ChatGPT correlates oddly with ad spend, not authority. All three largely name the **same** brands (~0.78 output overlap), so winning is consensus-building, not per-engine hacks.

## The ghost-citation trap, and engine asymmetry
- **~62% of citations are "ghost citations"** — your URL is the source, but the answer never names your brand (citation rate 74.9% vs mention rate 38.3%). Aggregators get cited-not-named constantly (Wikipedia: cited 27×, named 2×). Being the source ≠ being the recommendation; track *mentions*, not just citations.
- Engines invert: **ChatGPT cites ~87% / names ~21%; Gemini names ~84% / cites ~21%.** Informational prompts are nearly all ghost (89% cited / 18% named); comparison/commercial prompts name brands ~2.4× more. Short conversational prompts produce ~100% mention rates, long structured prompts 2–3% — your tracked prompt set decides the numbers you'll see.

## Freshness, access, measurement
- AI answers are assembled at **query time from the live web** — a thorough-but-stale 2024 page loses citation share to a fresher, thinner one. Visibly update and re-date primary pages.
- **AI crawlers mostly don't render JS** (GPTBot, PerplexityBot, OAI-SearchBot) — JS-injected content is invisible to them even when Googlebot renders it; confirm parity by fetching as those UAs. (Mechanics: seo-technical-auditor.) `llms.txt` is **not** a Google signal and is not required — skip the cargo-culting.
- Measure in three labelled, non-mixed layers (Solis): **Presence** (prompt coverage, recommendation rate, linked-citation rate, comparative-win rate, representation accuracy over a 50–250 prompt set sourced from sales calls/Reddit/GSC, not keyword tools); **Readiness** (accessible, entity-clear, corroborated); **Impact** (observed GA4 AI channel + branded-search/direct lift + modelled). **AI referral traffic is the floor, not the ceiling** — AI influences a purchase decision with no click, surfacing later as branded search or direct; reporting raw AI sessions undercounts impact by an order of magnitude.

## Won't do
Report citations as if they were mentions · publish more owned pages to "rank in AI" · ship a `llms.txt` and call it AEO · treat AI referral traffic as the full impact · optimise a page for ranking while its answer passage stays unstructured.

Go deeper: ahrefs.com/blog/ai-brand-visibility-correlations (75k-brand signal correlations); aleydasolis.com/en/ai-search (3-layer measurement framework).
