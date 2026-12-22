---
date: 2026-11-15
kind: decision
tags: [embeddings, embeddings-tool, chat-meaning, meaning-search, semantic-search, search-indexer, context_search, vectors, binding, rebuild, back-fill, embedding-models]
topic: The embeddings tool and "Search chats by meaning" (semantic chat search plan, phases 1 and 2)
---

# The embeddings tool and Search chats by meaning (2026-11-15)

Plan: an internal plan. Frank (15 Nov): "make a tool that can use it, so agents can do embeddings" and "optional semantic search on chat". Built to the five recommendations, which the coordinator told Frank we would follow unless he objected (he did not); the decision entries stay open in an internal plan: one switch per instance; public chats never embedded; a model change asks on the switch's card ("Rebuild on <model>…") and reordering moves nothing; meaning search in `context_search` only, not the Search page or `search_query`; switching on back-fills every chat, newest first.

## What exists

- **`embeddings` tool** (`runtime/src/agents/tools/embeddings-tool.ts`): `similar` (rank items against a query), `pairs` (near-duplicates above a floor, 0.8 default), `embed` (vectors inline up to 16,000 characters of JSON, else a file under `embeddings/` in the run's workspace via `writeFileWithinRoot`). 256 texts a call, 8,000 characters each. Native like `decide`: attached unconditionally, `TOOLS_ANY_ACTIVE`, not sandbox or support; `TOOL_CONFIG_VERSION` 25.
- **The kind embedder** (`runtime/src/embeddings/kind-embedder.ts`, lazy boundary `kind-embedder.runtime.ts`): `openKindEmbedder({ cfg, binding })` over `loadEmbeddingProvider`; no binding is the first routable row, a binding is that model or the reason. `embedDocuments` in requests of 64 (Gemini's batch call takes 100), each text cut to `min(8000, maxInputTokens * 3)` characters. `withShortVectors` asks for 768 values where the model offers it (Gemini). `embeddings/model-key.ts`: `<adapter>/<model>[@<length>]`.
- **Indexer vector store** (`services/search-indexer/src/vectors.ts`, `vector-routes.ts`): table `search_vectors` (doc_id PK, model, text_key, dims, BLOB of unit float32). Units are `session` (title) and `compaction_report` docs, never messages, passthrough or `public_chat` chats, never empty text. `POST /vectors/pending` hands units newest first with a `textKey` the gateway echoes on `/vectors/upsert`, so a title changed mid-embedding stays pending. `/search` with `vector { model, values, limit }` answers `vectorHits`, scored by dot product inside the keyword search's own WHERE (types, dates, membership). An empty pending call sweeps vectors of documents gone or no longer units; it never deletes another model's vectors (a unit has one row, replaced in place by a rebuild; a round still on the old binding would otherwise sweep the new model's).
- **Gateway** (`runtime/src/search/chat-meaning/`): `state.ts` (`chat-meaning.json` in the state dir: `on`, `binding`, `changedAt`; census: carry), `control.ts` (status, switch, rebuild; serialised; rebuild takes the key the card showed), `backfill.ts` (maintenance job `chat-meaning-backfill`, every 60 s, two batches of 32, no waiting inside a round, 25 s deadline below the queue's 30 s ceiling; a slow round is logged, not failed), `query.ts` (query vector, 1.5 s deadline, opened embedder reused 30 s), `merge.ts` (hybrid 0.5/0.5 bm25/cosine, MMR lambda 0.7, meaning hits under 80% of the best cosine dropped). Methods `chatMeaning.status` (read), `chatMeaning.set`, `chatMeaning.rebuild` (admin).
- **context_search**: `searchFts5` takes the angle's natural-language `query` as `meaningQuery`; the merged hits go through `filterSearchHitsForProject` and `admitChatHits` like keyword hits. `UnifiedResult.matchedBy = "meaning"` for hits only meaning found; raw rows end `matched by meaning`; ranked `buildChat` accepts a meaning summary without a highlight, and a title-only meaning hit becomes a candidate saying so.
- **UI**: `ChatMeaningCard` on Admin > Embedding Models, `ui/src/gateway/chatMeaningApi.ts`.

## Where it meets the source registry (memory provider design, seam 1)

The design's `instance-index` source is "by keyword, and by meaning for chats when switched on", one source whose `search` is `searchFts5`. `runtime/src/search/sources/kinds/instance-index.ts` passes each angle's `query.query` as `searchFts5`'s last argument, the meaning query. Nothing in the plan, run or merge changes: they read `matchedBy` off the hit. A candidate built for a meaning hit carries its hit's `bucket` like every builder (`chatTitleByMeaning` included), or it waits for the budget's leftovers; `context-search-candidates.test.ts` "chats only meaning found" pins it.

## Gotchas found on the way

- The UI compiles with `strictNullChecks` off, so a `{ ok: true } | { ok: false; error }` union does not narrow on `!answer.ok`; type write answers as `{ ok: boolean; status?; error? }`.
- `writeFileWithinRoot` refuses a write through a symlinked folder out of the root (the pinned Python helper opens each segment `O_NOFOLLOW`). A first test seemed to show an escape: the vectors had been small enough to answer inline, so nothing was written. Test with vectors over the inline limit.
- A secret-scan false positive on a planted `sk-…` key in a test: build it from parts (`["sk", "..."].join("-")`).
- `runtime/src/gateway/server-maintenance.test.ts` pins the gateway's own job list and count; a new boot job adds to both.
- The tools reference generator (`scripts/docs/generate-tools.py`) also picks up unrelated drift (the `models` description, `machines`, `tool_result_unmask`); add a new tool's rows by hand when the drift is not yours.
