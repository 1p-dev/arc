---
date: 2026-11-12
kind: decision
tags: [models, catalogue, perplexity, embeddings, memory-search]
topic: Perplexity pplx-embed as a memory-search embedding provider, and the int8 decode its direct route needs
---

# Perplexity embeddings in memory search (2026-11-12)

Catalogue revision 204 adds an `embedding` block to `perplexity.jsonc`, and memory search gains a `perplexity` provider (`runtime/src/memory/embeddings-perplexity.ts`). It is chosen by name (`agents.defaults.memorySearch.provider: "perplexity"`, or as `fallback`). It is not in the `auto` order: `auto` keeps trying only OpenAI, Gemini, Voyage and Mistral, so no existing install changes behaviour.

## Rows

- `pplx-embed-v1-4b` (the default): 2,560 dimensions, 32,000 tokens, $0.03 per 1M tokens.
- `pplx-embed-v1-0.6b`: 1,024 dimensions, 32,000 tokens, $0.004 per 1M tokens. The page says $0.004, and the live `usage.cost` agreed (4e-9 for one token).
- Not curated: `pplx-embed-context-v1-0.6b` and `-4b` (contextual models that embed a document's chunks together). Memory search sends texts alone, and their request shape was not probed.
- The page states "32K" for the context and no limit per input, so `maxInputTokens` is 32,000. A request takes up to 512 texts and 120,000 tokens (the page; not probed).

## The direct route answers only int8

Probed 2026-11-12 on `POST https://api.perplexity.ai/v1/embeddings`: a request with no `encoding_format` and one with `"base64_int8"` both answer a base64 string of one byte per dimension; `"float"` answers 400; `dimensions` 1,024 on the 4b answers 1,024 bytes and 3,000 answers 400 (256 to 2,560 is allowed). A vector is each byte read as a signed int8, divided by 128. `decodePerplexityEmbedding` does that. The vectors are the same ones OpenRouter returns as floats for `perplexity/pplx-embed-v1-4b` (cosine 1.000000 on 24 texts, checked by the Fold team), so an index built on one route can be queried on the other. They are not unit length (the 4b's norm was 22.2), and cosine is what the manager uses, as for Voyage and OpenAI.

The adapter sends `encoding_format: "base64_int8"` only when the base URL's host is `api.perplexity.ai`. With `remote.baseUrl` set to another host (OpenRouter's `https://openrouter.ai/api/v1`) it sends a plain request and reads the floats that come back. It does not send OpenRouter's `provider: {"zdr": true}`: a configured OpenRouter route today goes through the `openai` provider's own settings, and nothing here adds the field.

Live check through the adapter (a few millionths of a dollar): similar sentences cosine 0.54 on both models, unrelated 0.07 (4b) and -0.02 (0.6b); a query embedded alone equals the same text embedded in a batch.

## Retention

By default the direct API keeps content under Perplexity's API terms (23 January 2026: no training on customer content). Zero data retention is for eligible accounts under a written agreement. The catalogue has no retention field for embeddings, so the row's tagline and the file's comment say so. A `retention` field on the embedding row would let a UI and the fallback chain act on it; that is not built.

## Not done

- No Fold benchmark numbers or score thresholds are recorded here: they are Fold's.
- The 512-text and 120,000-token request limits are not enforced by the adapter; the manager's batch sizes are its own.
- No batch API (`remote.batch`) for Perplexity.
