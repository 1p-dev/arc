---
name: ai-integration
parent: ai-core
description: "Wiring models into production: streaming, retries/idempotency, structured output, RAG pipelines, and the failure modes that bite at scale."
metadata: {"player-one": {"emoji": "🔗", "always": false}}
disable-model-invocation: true
---

## Streaming and timeouts

The default 30–60s read timeout on most HTTP clients, proxies, and load balancers is shorter than many LLM responses — they fire mid-stream. Raise them, and add your OWN keepalive layer: even when the provider sends keepalives, an intermediate proxy/cache can idle the connection. Disable upstream response buffering (Nginx `proxy_buffering off`, equivalents elsewhere) or SSE never reaches the client. Forward the SSE bytes unchanged when proxying — re-serializing adds latency and bugs. On client disconnect, propagate cancellation by closing the upstream connection or you pay for orphaned generations. Set a separate first-chunk (TTFT) timeout distinct from the idle-between-chunks timeout; many libraries enforce only one, so a slow first token hangs forever.

## Retries and idempotency

Retry ONLY 408/409/429/5xx and connect/read timeouts — never other 4xx. Exponential backoff with jitter, cap ~2s, and honor `Retry-After` when present. The real hazard: one user action triggers many model+tool calls, so a mid-run retry re-executes already-completed tool calls. At-least-once is reality. Send an `Idempotency-Key` on every *mutating* tool call; if the vendor doesn't support it, keep your own `{key → result}` ledger and check before executing. That is what stops double-charges and duplicate emails. Don't retry blindly on a streaming timeout — you stack duplicate generations during the exact window the provider is slow. Add a circuit breaker (e.g. trip at >50% errors over a 30s window with ≥10 calls, ~20s cooldown) that falls back to a cached/degraded answer.

## Budgets

Set a single global deadline for the whole exchange and have each step draw from the remaining budget (`min(step_max, remaining)`), not its own fixed timeout. This caps p99 tail latency — without it, sequential planning+tool steps each near their own ceiling and the tail blows out.

## Structured output

Constrained/JSON mode measurably DEGRADES reasoning by forcing token order — the model commits to an answer field before it can think (per *Let Me Speak Freely?*). Fix: put a free-text `reasoning`/scratchpad field FIRST in the schema, answer fields after. Even with constrained decoding enforcing surface validity, you still get hallucinated extra fields, wrong types, and broken cross-field consistency — validate against a strict schema (Pydantic/JSON Schema) anyway. Distinguish intermediate tool outputs (validated per-tool) from final output (validated against your top-level app schema).

## RAG and data pipelines

~80% of RAG failures come from ingestion/chunking, not the model. What actually moves the needle: a reranker over the candidate set, and context expansion (return neighboring chunks, not just the hit). What mostly doesn't: exotic embedding models, huge `k`, elaborate query expansion. Chunk so each piece answers a question standalone; hybrid (BM25 + vector) beats pure vector. Treat the pipeline as ETL: keep a manifest of `{doc → content-hash, timestamp}`, re-embed only what changed, and DELETE chunks for removed docs — stale chunks serving months-old answers is the classic silent bug. Tag every vector with embedding model name+version; a mixed-version index returns subtly wrong neighbors that monitoring won't flag (a v3 query can't match v2 docs). Changing the embedding model means re-embedding the whole corpus. Run a golden set of 20–50 known-answer queries on every pipeline change; a 7% week-over-week drop is your early drift warning.

## Caching

Provider prompt caching is byte-for-byte prefix matching — one changed character invalidates everything after it, so put stable content (system prompt, few-shot) before volatile content (retrieved chunks, user turn). A cache write costs ~1.25x a normal input token, so break-even is ~2 reads within the TTL; skip caching one-shot prompts. Track hit-rate as a first-class SLO — a silent drop (e.g. 85%→40%) doubles spend with no error.

Go deeper: arXiv 2408.02442 "Let Me Speak Freely?" (format restriction vs reasoning); TianPan.co "Embedding Models in Production: Versioning and the Index Drift Problem."
