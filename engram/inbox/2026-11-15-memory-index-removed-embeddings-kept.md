---
date: 2026-11-15
kind: decision
tags: [memory, memory-index, embeddings, embedding-models, qmd, memory-core, memory_search, config, legacy, accept-on-load, removal, arc]
topic: the old OpenClaw per-agent memory index is removed (runtime/src/memory/), the embedding layer is kept in runtime/src/embeddings/, hybrid and MMR in runtime/src/search/, and the memorySearch, memory.backend, memory.qmd and compaction.postIndexSync settings are retired with the accept-on-load pattern
---

# The per-agent memory index is removed; the embedding layer stays (2026-11-15)

Frank's decision (15 Nov): remove the old per-agent memory index, keep the embedding layer for the next lane (an agent tool for embeddings, and optional semantic search over chats in our own search indexer). Nothing in the current design used the index: the memory slot was "none", so `memory_search` and `memory_get` were never registered; the post-compaction sync did nothing by default; the Embedding Models page's `doctor.memory.status` was its only live caller, and it made one paid embed on every page load.

## Where the kept pieces live

- `runtime/src/embeddings/`: `provider.ts` (`createEmbeddingProvider`, `auto` = first routable row of the embeddings list), `on-connection.ts` (the one place it asks the provider access seam), the adapters `openai.ts`, `gemini.ts`, `voyage.ts`, `mistral.ts`, `perplexity.ts`, `ollama.ts`, `remote-*.ts`, `post-json.ts`, `catalogue.ts` (`EMBEDDING_ADAPTERS`, `embeddingAdapter`, renamed from the `MEMORY_*` names), `kind.ts` (`embeddingKindOrder`), `probe.ts` (the Test button, `embedding.probe`), `unavailable.ts` (neutral sentences, no "memory search matches by text"), `model-limits.ts`, `inputs.ts`, `vectors.ts`, and `binding.ts`: `loadEmbeddingProvider({ cfg, agentDir?, binding })` keeps an index on the model that built it (null binding = the list chooses), `sameEmbeddingModel`.
- `runtime/src/search/hybrid.ts` (now pure and synchronous: the memory-path temporal decay went), `runtime/src/search/mmr.ts`, `runtime/src/search/query-expansion.ts` (compaction-safeguard uses it).
- `runtime/src/infra/node-sqlite.ts` (`requireNodeSqlite`, used by about 15 stores).
- `runtime/src/plugins/memory-prompt-section.ts` (the memory plugin prompt-section API stays; `memory.citations` stays).

## What went

The engine (manager, sync, search, the sqlite and vec tables, the cache, watchers), QMD, batch embedding APIs, multimodal memory, node-llama local embeddings (no `local` provider any more), `extensions/memory-core` and its `plugin-sdk/memory-core` seam, the old tool and its tool-catalogue entries (and `group:memory`), the plugin runtime's `tools` surface (`createMemorySearchTool`, `createMemoryGetTool`, `registerMemoryCli`), `1p memory`, the memory line in `1p status` and the `memory`/`memoryPlugin` fields of `status --json`, `doctor.memory.status`, `memory.embedding.indexes`/`.rebuild`, the rebuild gates (`confirmRebuild`, `confirmedIndexes`) on the kind-list writes and account places, the models tool's embedding card, and the post-compaction memory sync. The memory slot default is now `"none"`, and `memory-core` is in `LEGACY_REMOVED_PLUGIN_IDS` (config/validation.ts) so a stored slot or deny entry naming it warns instead of refusing the config (the Sonnet review caught this). The embedding kind's label is Embeddings.

## Config

`agents.defaults.memorySearch`, `agents.list[].memorySearch`, top-level `memorySearch`, `memory.backend`, `memory.qmd` and `agents.defaults.compaction.postIndexSync` are `acceptOnLoad` legacy rules (legacy.rules.ts) with one migration, `remove-memory-index-settings` (legacy.migrations.part-3.ts); `config/retired-memory-search-keys.boot.test.ts` runs the boot end to end. The embedding pick (`memorySearch.provider/model`, from defaults, else top level, else the legacy `agent` block) is read from the config as stored by the boot seed (`retiredPicksOf` in gateway/kind-lists-seed.ts) and held by `retiredPicksAwaitingCarry`. Agent files drop `memorySearch` on read (`withoutRetiredAgentEntryKeys`). Index files under `<state>/memory/` stay on disk.

## Dependencies and plugins

- `node-llama-cpp` (peer dependency, the workspace build list, the npm release check) and `sqlite-vec` left `runtime/package.json` and the lockfile. The lock was regenerated on a runner: the runner's own frozen install refuses a commit whose manifest no longer matches its lock, so the job ran on the commit before, wrote the new manifest from the later commit (`git show <sha>:runtime/package.json`), ran `pnpm install --lockfile-only`, printed `git diff` into the log and restored the files. pnpm also wrote the registry's deprecation notes on four packages (metadata only).
- Third-party plugins that called `api.runtime.tools.*` or `registerMemoryCli` break; none in this repo did.

## Gotchas met

- `git diff origin/main..HEAD` in a long lane lists other sessions' changes once someone fetches: build touched-file lists from the lane's base sha.
- `pnpm plugin-sdk:api:gen` ran out of heap on a light runner (5 GB); `config:schema:gen` and `config:docs:gen` were fine there. The generated diff was printed between markers in the run log and applied locally with `git apply`.
- Formatting can be fixed the same way: `oxfmt --write` on the runner, `git diff` into the log, `git apply` here.
