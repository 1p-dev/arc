---
name: ai-prompt-context
parent: ai-core
description: "Hard-won prompt/context engineering: context rot thresholds, the format tax, field ordering, when few-shot and CoT backfire."
metadata: {"player-one": {"emoji": "📝", "always": false}}
disable-model-invocation: true
---

# Prompt & context engineering — the non-obvious

Treat the context window as a scarce attention budget, not storage. Most "model" failures in production are context failures: irrelevant retrieval, stale history, distractors. Fix the inputs before blaming the model.

## Context rot (this is the big one)

Recall degrades continuously as tokens grow — there is no safe "it fits in the window" zone. Chroma's 2025 study found all 18 frontier models (incl. Opus 4, Gemini 2.5, GPT-4.1) degrade at *every* length increment. Practical numbers:
- Noticeable degradation around **~50K tokens** even in a 200K window. Don't fill the window because you can.
- Position effects: under 50% full, accuracy is U-shaped — strong at start (primacy) and end (recency), ~30% accuracy drop in the middle. Over 50% full, it shifts to *distance-from-end* decay (recent > middle > early). Put the task instruction and the most critical facts at the very start or very end, never buried mid-context.
- **Distractors hurt more than length.** A few semantically-similar-but-wrong chunks degrade more than the same tokens of clean filler. Coherent-but-irrelevant documents score *worse* than shuffled noise. Aggressively cut near-misses from retrieval; don't pad to "give more context."
- Failure scales super-linearly with task length: roughly doubling duration quadruples failure rate. Long agent runs need active context management, not bigger windows.

## The format tax (structured outputs)

Forcing JSON/schema output costs reasoning accuracy: ~3-5% on closed models, 5-8% on open/small ones, up to 4-7% on math. Root cause: left-to-right generation under a schema forces the answer field before reasoning exists.
- **Field order is load-bearing.** Put reasoning/scratchpad fields *before* answer fields in the schema. An answer-first schema is a CoT killer.
- Schema-valid ≠ correct. Constrained decoding guarantees shape, not semantics (`{"rating":1,"sentiment":"positive"}` validates fine). Always validate meaning downstream.
- Best recovery: let the model reason in free text first, then a cheap second pass (or a `reasoning` field) reformats to schema. Recovers most of the loss. Reserve strict mode for when you genuinely can't post-validate.

## When few-shot and CoT backfire

- On strong/reasoning models, exemplar CoT demos can *reduce* accuracy (drops up to ~35% on some math sets) — the model's own reasoning beats your demonstrated reasoning. Try zero-shot first on capable models; add shots only if evals show a win.
- Few-shot is fragile: example choice, order, and even formatting cause large swings. Optimal shot count is often well below the max you could fit. More examples ≠ better.
- "Think step by step" can hurt pattern/recall tasks where implicit reasoning already wins. CoT is for genuine multi-step problems, not a default.

## System prompt altitude & context layout

- Right altitude: not hardcoded brittle if/else logic, not vague "use good judgment." Give strong heuristics. Start minimal on your best model, add instructions only against observed failure modes.
- Tool-design smell: if a human engineer can't say which of two tools applies in a situation, the agent can't either — merge or disambiguate them.
- Prefer just-in-time retrieval (pass file paths/IDs/queries, let the agent load on demand) over pre-stuffing everything. Progressive disclosure beats a fat prompt.
- For long runs: compaction (summarize history, keep architectural decisions + open bugs, drop redundant tool output) and external note-taking (agent writes durable state to a file, re-reads it) sustain coherence past the window. Compact preventively, not at the cliff.
- Order context by change frequency for prompt caching: stable system prompt/tools first, volatile user/turn data last. One early-token change invalidates the whole cached prefix — keep tool ordering byte-stable.

Go deeper: Anthropic, "Effective context engineering for AI agents" (anthropic.com/engineering); Chroma Research, "Context Rot" (research.trychroma.com).
