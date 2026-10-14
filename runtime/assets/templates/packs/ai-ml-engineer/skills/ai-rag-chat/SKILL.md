---
name: ai-rag-chat
parent: ai-core
description: "RAG and knowledge assistants done right: contextual retrieval, the query-rewrite step everyone skips, lost-in-the-middle, and confidence-based human handoff."
metadata: {"player-one": {"emoji": "💬", "always": false}}
disable-model-invocation: true
---

# RAG and knowledge assistants

ai-core already owns grounding, the eval gate, and the complexity ladder. This is the retrieval- and chat-specific craft that ai-core doesn't cover.

## Decide whether you even need RAG

- **Under ~200K tokens (~500 pages)? Don't build a pipeline — stuff the whole corpus in the prompt with caching.** Chunking + retrieval only earns its complexity above that. Most internal "RAG" projects sit below the line, where a single cached call beats them on accuracy and ops.

## Retrieval — what actually moves the needle

- **Hybrid + rerank is the default that ships, not pure vector.** Naive dense-only retrieval fails ~40% of the time. Run dense + BM25/keyword in parallel and fuse — semantic search alone whiffs on exact terms (error codes, SKUs, names, version numbers) that BM25 nails.
- **Contextual Retrieval is the highest-ROI upgrade.** Before embedding each chunk, prepend 50–100 tokens of LLM-generated context situating it in its parent doc, and index that for *both* embeddings and BM25. Anthropic's numbers: −35% retrieval failures (contextual embeddings), −49% (+ contextual BM25), **−67% with reranking on top**. Prompt-cache the parent doc so contextualizing costs ~$1.02 per million doc tokens.
- **Reranking is the single best add.** Over-retrieve a wide candidate set (~100–150), cross-encoder rerank, keep the **top ~20** — passing top-20 to the model beats top-5/10. Costs one extra hop of latency; almost always worth it.
- **Stop polishing chunkers.** Teams burn weeks on semantic/discourse chunking to beat plain 800-token / 150-overlap by a rounding error. Spend that effort on contextual prepending, hybrid+rerank, and source-data hygiene instead. Use **hierarchical / parent-document** retrieval (small chunks to find, parent chunk to answer) — that's the pattern with real gains.

## The failure that hides upstream of retrieval

- **Metadata filters silently delete the right doc before search runs.** Over-aggressive tenant/locale/version/plan/freshness filters drop the answer from the candidate pool — you'll stare at embeddings and rerankers while the bug is one layer earlier. Log the candidate set *pre-filter*.
- **Lost-in-the-middle: position matters even when retrieval is correct.** Models show a U-shaped curve — a right answer buried in the middle of a long context can drop accuracy 20%+. Put the strongest reranked chunks at the **start and end**, not the middle. Fewer, better chunks beat dumping 50.

## Conversational layer — the step most pipelines skip

- **Rewrite the query before you ever embed it.** Over 60% of follow-ups carry unresolved coreference ("which one's cheapest?", "what about that?"). Embed them raw and you retrieve generic junk — there's no topical anchor. An LLM **decontextualize step** that resolves pronouns and folds in prior turns is the difference; retrieval recall on later turns otherwise collapses (~0.89 → ~0.47).
- Pass conversation history to *generation* but the rewritten standalone query to *retrieval*. They are not the same string.

## Fallback and human handoff

- **Trust calibration, not the model's stated confidence.** RLHF models are miscalibrated — a self-reported "90%" is often ~75% real. Set escalation thresholds from eval data, tighter on high-risk intents (refunds, legal, account changes).
- **Hand off with full context or you've created a double-contact.** Transfer the transcript, detected intent, and CRM/account context — never a cold "talk to a human." The winning systems aren't the highest-containment ones; they're the ones that know precisely when they're out of depth.
- **Benchmarks:** new bots land 20–40% containment; mature ones reach 70–90%. Track *containment* (AI resolved, no escalation) separately from *deflection* (never reached a human, includes ragequits) — they get conflated and deflection flatters you.

## Go deeper

- Anthropic, *Contextual Retrieval in AI Systems* — the prepend-context method, exact failure-rate numbers, the 200K-token cutoff.
- Liu et al., *Lost in the Middle* (TACL 2024) — the positional U-curve that dictates how you order reranked chunks.
