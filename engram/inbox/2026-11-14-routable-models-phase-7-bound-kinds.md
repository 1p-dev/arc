---
date: 2026-11-14
kind: decision
tags: [routing, kind-resolver, embeddings, live-voice, memory-index, bound-kinds, routable-lists, seed, rebuild, safety]
topic: Routable model lists, phase 7: the bound kinds, embeddings and live voice
---

# Routable lists, phase 7: the bound kinds (2026-11-14)

Plan: an internal plan, phase 7. Two kinds where a different model is the wrong answer to a failure: `embedding` and `live-voice` (`LISTED_KINDS` has nine kinds). Frank: "embedding models was not done ... or voice".

## Embeddings: an index never moves model by itself

- **The rule.** An index that is built is bound to the model that made its vectors. The order of the list only chooses the model a NEW index is built on (`memory/embedding-kind.ts`: a row is `adapter/model` in memory's own spelling, `gemini` not `google`; a local file on disk first, as "auto" always did; Ollama and custom connections once placed).
- **Layer 1, the provider.** `memory/embedding-target.ts` `loadEmbeddingProvider`: when the index file has a meta row with a real model (`readIndexBinding`, read-only sqlite), the provider is re-created from that binding, whatever the list, the setting or the connected providers say. If it cannot serve, or the catalogue now serves the model under another id, the answer is no provider and `EmbeddingUnavailable` `index-bound` with the cause; search matches by text. Nothing picks another model.
- **Layer 2, the sync.** `embedding-binding.ts` `decideModelMove` is the only decision that lets `runSync` change a model: `build` (nothing bound), `same`, `adopt-key` (same model through another account: only the key is recorded), `rebuild` (only while `rebuildConfirmed`), `hold-other-model`, `hold-no-model`. A held index returns before any reindex or embedding, and a forced reindex of it throws. A text-only index (no vectors) is bound to nothing and builds on the first routable row when a provider appears. Before this, losing the provider rewrote the index as text-only and wiped the chunks (`syncMemoryFiles` skips with no provider); that path is gone too.
- **The only mover.** `MemoryIndexManager.rebuildOnModel({ confirmed: true })` (the flag is a literal type and checked at run time) sets `rebuildConfirmed` for one forced sync, waits for a sync in flight first, and restores the old provider and index if it fails; `runSafeReindex` already builds beside the live file. It is started by `startEmbeddingRebuild` (`memory/embedding-rebuild.ts`), called only from `memory.embedding.rebuild` (needs `confirmed: true`) and from `routing.kind.set`/`reset` with `confirmRebuild: true`.
- **The ask.** `routing.kind.set`/`reset` for `embedding` refuse with `details.reason = embedding_rebuild_needs_confirmation` (naming the agents) when the new first row would leave an index on another model, i.e. when the first candidate changes AND an index of an agent with no choice of its own is built on another model (`indexesMovedBy`). A move that does not change the first row never asks. The UI (`MemoryModelsSection` over `KindLists`' new `confirmWrite`) shows a dialog with a plain warning (bills the provider, search blind until it finishes); a yes sends the same write with `confirmRebuild`. A differing index also shows a notice with "Rebuild on ..." (`memory.embedding.indexes`).
- **The `models` tool.** `set embedding` always asks the operator on a card, the main agent included (it used to take `confirm: true` from the agent itself); approving the card is the confirmation (`applyFirstRow` sends `confirmRebuild: true`). The card says it rebuilds.
- **The fallback is gone.** `memorySearch.fallback` and `activateFallbackProvider`/`shouldFallbackOnError` (rebuild the whole index on the fallback's model when an error text matched `/embedding|embeddings|batch/`) are deleted; a legacy rule and migration (`remove-memory-search-fallback`, `retired-memory-search-keys.ts`) remove the key by path on load, also from an agent's own file, and the notice names the path, never the value. The re-add record does not name it (not a credential).
- **The guard.** `memory/embedding-binding.guard.test.ts` reads the tree: no fallback identifiers in memory, one reindex call site in `runSync`'s `needsFullReindex` branch which never compares a model, `decideModelMove` called only by the sync, `rebuildConfirmed = true` only in `rebuildOnModel`, `rebuildOnModel` only from `embedding-rebuild.ts`, `startEmbeddingRebuild` only from the two confirmed handlers, `createEmbeddingProvider` only in four places. Behaviour: `manager.bound-index.test.ts` (list moves, no provider, indexing error, wrong provider in hand, text-only then built, confirmed rebuild, failed rebuild).
- **Config reads.** `agents.defaults.memorySearch.provider` and `.model` are no longer read to choose (an agent's own override is, and a multimodal setup's Gemini choice); `outputDimensionality` stays a setting and is recorded in the index meta, so a bound Gemini index is re-created with the length it was built with.

## The seed

`kind-lists-seed.ts` carries `agents.defaults.memorySearch.provider` and `.model` into the first `embedding` row, once per value (provider as memory spells it, a catalogue default when no model is named, `local/<modelPath>`, `ollama/<model>`, `<custom id>/<model>`), reported to the re-add check as a retired setting under `embedding`. An existing index is bound to its meta, so the seed changes no index; the carried row only names what a new one uses.

## Live voice

`voice/live-voice-kind.ts`: a row is a voice provider; default order is the operator's provider order, then the catalogue's. `voice.session.start` replaces "the one connected provider when exactly one" with the first candidate of the list (else the first row, so a start that cannot be served fails with that provider's own reason). Read once, before the call registers: a stored provider (own voice), a stored model or voice that names a provider, and a request's provider all come first and are never moved; nothing else reads the list (a test scans for readers), so nothing switches during a call. The voice-bot, `tunnel.ts` and the wire format are untouched. `models.purposes` answers `liveVoice.lists` (a sibling of `purposes`, not a purpose); Voice Models draws "Live calls".

## Decisions I took

- The kind is `embedding` (like the purpose and the `models` tool's setting), not `embeddings`.
- A providerKey-only difference (same provider and model through another account or endpoint) adopts the key and does not rebuild; before, it reindexed.
- The Embedding Models page keeps its "names neither memory nor Fold" rule: the words are "search index" and "search".
- `memory.embedding.rebuild` is one agent's or every agent's; an agent's own setting that differs from its index is offered the same rebuild, never forced.

## Left

- Phase 8: the config keys (`agents.defaults.memorySearch.provider/model`) leave the schema, the guard across kinds.
- The health line on the page still makes one paid embed call per load (old FOLLOW-UP).
