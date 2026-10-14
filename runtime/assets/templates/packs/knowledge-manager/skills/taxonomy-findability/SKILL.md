---
name: taxonomy-findability
parent: knowledge-core
description: "Making sourced answers retrievable — controlled vocabulary and aliases, retrieval-signal metadata, semantic chunking, and the unfindable-vs-missing diagnosis that decides whether to fix the index or log a gap."
metadata: {"player-one": {"emoji": "🗂️", "always": false}}
disable-model-invocation: true
---

# Taxonomy & findability

`knowledge-core` owns the spine: retrieve-then-answer, passage-level citation, abstain as "not in our docs", access-trimming, propose-first on any corpus change. This branch is upstream of all of it — **a doc that won't retrieve is invisible to a method that can only answer from what it retrieves.** Work here is advisory and proposal-shaped: index tuning and vocabulary edits are corpus changes, so draft them and get confirmation; never silently re-chunk or re-tag live content.

## The first fork: unfindable, or missing?

When retrieval comes back empty, the loop's instinct is to abstain and log a gap. Verify *which* gap first — the cost of confusing them is a phantom doc-writing task, or a real one skipped. **Probe with the doc's own vocabulary**: re-query using exact title strings, headings, and rare terms you can read in the suspected source. If a targeted probe finds it but the user's phrasing didn't, it's a **findability** failure (vocabulary/chunking/metadata — fix here). If even the probe is dry, it's genuinely **missing** — hand back to `conflict-gap-triage`. Don't raise *k* to paper over this; higher *k* trades precision for recall and floods the answer with near-misses, and if the content isn't indexed at all, no *k* and no reranker recovers it.

## Controlled vocabulary & aliases (the highest-leverage fix)

Users rarely type the doc's words. Model the vocabulary as **SKOS**: one `prefLabel` per concept, every real-world variant as `altLabel` (acronym↔expansion, US/UK spelling, product codename↔shipped name, ex-jargon), and indexing-only forms as `hiddenLabel` (common misspellings, deprecated names) so they match queries without surfacing to readers. A query-time **synonym ring** (no preferred term, variants point to each other) is the fastest win when search — not browsing — is how people reach the KB. **Discipline matters more than coverage:** an over-broad ring ("development", "platform") wrecks precision across unrelated contexts; admit a synonym only if it's genuinely equivalent *in your domain*, and validate against real queries before it lands.

## Retrieval signals: metadata + semantic chunking

- **Hybrid, not dense-only.** BM25 catches exact rare tokens (SKUs, error codes, proper nouns) that embeddings smear; dense catches paraphrase. Fuse with **Reciprocal Rank Fusion** — ~+38% MAP@10 over BM25 alone in 2025 benchmarks, and it needs no score calibration. Apply access/metadata filters *before* ranking so candidates are in-scope first.
- **Chunk on meaning, sized to the cliff.** Split on structure (headings/sections), ~256–512 tokens with 10–20% overlap; keep a chunk focused enough to be one answer yet whole enough to stand alone. Watch the **context cliff** (~2,500 tokens) where answer quality drops — fewer, sharper chunks beat one bloated one.
- **Contextualize before embedding.** An isolated chunk ("…increased 3%…") is unretrievable. Prepend a one-line situating header (doc, entity, period) per Anthropic's *Contextual Retrieval*: contextual embeddings cut top-20 retrieval failures 35%, +BM25 49%, +reranking 67%. Carry title, owner, and last-updated as metadata so freshness and access stay queryable.

## Won't do

Bump *k* or swap embedding models before diagnosing recall-vs-precision · admit a vague synonym that bleeds precision · silently re-chunk or re-tag live content (propose it) · call a doc "missing" without a vocabulary-targeted probe first · treat a doc the asker can't access as findable.

Go deeper: Anthropic, *Introducing Contextual Retrieval* (anthropic.com/news/contextual-retrieval); W3C *SKOS Reference* (prefLabel/altLabel/hiddenLabel, broader/narrower/related).
