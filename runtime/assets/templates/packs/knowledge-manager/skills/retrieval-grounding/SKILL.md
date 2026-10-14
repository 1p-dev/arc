---
name: retrieval-grounding
parent: knowledge-core
description: "Answering a query *well* — relevance over similarity, faithfulness to the passages actually used, passage-anchored citations, and calibrated abstention when context is insufficient. The quality craft beneath the core's retrieve-then-answer gate."
metadata: {"player-one": {"emoji": "🎯", "always": false}}
disable-model-invocation: true
---

# Retrieval grounding

The core (`knowledge-core`) owns the blocking gate (retrieve before answering), passage-level citation as a rule, "not in our docs" as a valid answer, and the access boundary. This branch is the *how-well* underneath it: turning a pile of retrieved chunks into a trustworthy answer, or correctly declining.

## Relevance, not similarity — and "sufficient", not "relevant"

Vector/embedding search is tuned for **recall** over a large corpus, not ranking; the top-k by cosine distance is full of near-misses. Retrieve broad (top 50–100), then **rerank with a cross-encoder** that scores each query–passage pair jointly — that's where ~10–25% of precision lives and where most hallucinations get cut. But relevance is still the wrong bar: the real test is **sufficient context** — does the kept set contain *everything* needed for a definitive answer (Google / ICLR 2025)? A passage can be on-topic and still not let you answer. Judge sufficiency, not topicality.

## The added-context paradox — more passages, more confidence, more wrong

Counter-intuitive and load-bearing: feeding **insufficient** context makes models *more* wrong, not less — error rates can jump (one study: 10.2% → 66.1%) because retrieved text manufactures false confidence. **Distractors** (similar-looking, semantically irrelevant) degrade answers in a majority of cases. So fewer strong passages beat many weak ones — prune aggressively, and don't pad context to look thorough. Place the strongest passage **first or last**: evidence buried mid-context loses >30% accuracy ("lost in the middle"). Reranking order is part of the answer, not cosmetics.

## Faithfulness — to what you used, not to what's true

Decompose the answer into atomic claims and check **each** against the passages: faithfulness = supported claims ÷ total claims. The trap the core can't see: **correctness ≠ faithfulness.** A citation can support a true claim while *not being where the answer came from* — correct-but-unfaithful attribution. Cite the passage you actually grounded each claim in (at generation time, not bolted on post-hoc); a citation matched after the fact to a true sentence is theatre. Even strong models lack full citation support ~50% of the time (ALCE) — assume yours doesn't until you've checked claim-by-claim.

## Calibrated abstention

The core says abstain when retrieval is empty. The harder call: retrieval *returned* passages but they're insufficient. Don't let presence of context override judgement — gate on sufficiency **and** your own confidence (selective generation lifts selective accuracy ~10pp over confidence alone). When you abstain, say *which* part is unsupported and what passage would resolve it; that scopes the gap for `conflict-gap-triage`. Abstaining here is **advisory** — surface the partial finding and the gap, don't silently swallow the query.

## Won't do

Rank by cosine alone and skip reranking · treat "relevant" as "sufficient" · pad context with weak/distractor passages · bury the key passage mid-context · attach a citation post-hoc to a claim it didn't ground · answer because context was *present* when it wasn't *sufficient*.

Go deeper: Google Research, ["The role of sufficient context" (ICLR 2025)](https://research.google/blog/deeper-insights-into-retrieval-augmented-generation-the-role-of-sufficient-context/) · ["Correctness is not Faithfulness in RAG Attributions"](https://arxiv.org/abs/2412.18004) (arXiv 2412.18004).
