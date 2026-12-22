---
date: 2026-11-12
kind: decision
tags: [providers, provider-access, memory-search, embeddings, judge, config, legacy-migration, voyage]
topic: One provider connection, phase 1 - the provider access seam, memory-search embeddings on it, the retired memorySearch.remote key settings, and the judge on the same seam
---

# One provider connection, phase 1: the access seam and memory-search embeddings (2026-11-12)

Plan: an internal plan, phase 1. Operator rulings: "providers are providers, we dont want multiple ways of doing this"; "if you add a provider it should add whatever models it supports"; "dont worry too much about migration, people can simply re-add the providers"; a key in the environment is never used to call a provider.

## The seam

`runtime/src/agents/providers/provider-access.ts` is the one way a part other than chat's dispatch asks for a provider. It reads the credential store's accounts and the providers store's row, and nothing else.

- `providerAccessStatus({ provider, cfg, agentDir })` answers which account would serve, without reading a key: `{ ok: true, profileId }` or `{ ok: false, reason }`.
- `resolveProviderAccess(...)` adds the key and the endpoint: `{ ok: true, apiKey, baseUrl, profileId }`.
- The reasons are a closed set, `PROVIDER_ACCESS_REASONS`: `not-connected` (no account in the credential store), `switched-off` (the providers store's switch, or every account switched off), `unavailable` (accounts cooling down or failing, an unreadable store, a key that would not resolve), `needs-api-key` (connected only by a sign-in, an OAuth or token credential).
- The account is chosen by `selectAuthProfile` with the provider's non-API-key accounts excluded, then resolved by its profile id through `resolveApiKeyForProvider({ profileId, apiKeyOnly: true })`. The profile-id path goes straight to that account and never reaches the resolver's environment, inline or synthetic steps, so no new option was needed on the resolver.
- The endpoint is the store row's `baseUrl`, else `KNOWN_PROVIDERS`. `models.providers.<id>.baseUrl` and `.headers` in the config are not read.
- Exported to extensions from `player-one/plugin-sdk/provider-auth`. No new subpath, so `add-seam` registrations are unchanged and the API baseline did not move.

## Memory search

- One ordered adapter table, `MEMORY_EMBEDDING_ADAPTERS` in `runtime/src/memory/embedding-catalogue.ts`: OpenAI, Google (memory's id `gemini`), Voyage, Mistral, Perplexity. "Auto" takes the first whose connection can serve. A test holds the table to the catalogue: every provider file with an `embedding` block has an adapter, and every adapter a block. The schema keeps no copy: `provider` and `fallback` are strings.
- `runtime/src/memory/embeddings-on-connection.ts` is the one place memory calls the seam. Each adapter now takes an `EmbeddingConnection` (`{ apiKey, baseUrl }`) and resolves nothing itself.
- Gemini: one key, sent as `x-goog-api-key` in the client's headers. The environment key list (`collectProviderApiKeysForExecution`) and the rotation went. Side effect: Gemini batch requests now carry the key. Before, they carried none, because the key was added only to direct requests.
- A custom endpoint is a custom provider connection named as `memorySearch.provider`, embedding on OpenAI's wire with `memorySearch.model`. A built-in provider with no embedding block (Anthropic, Player One Provider) is refused as `does-not-embed` before the seam is asked, so the platform's managed voice key (`player-one-voice:platform`) is never sent memory text.
- No usable provider is a value, `EmbeddingUnavailable` (`no-provider`, `does-not-embed` or a seam reason), carried into the manager's status (`custom.providerUnavailable`), the `doctor.memory.status` probe (`embedding.unavailable`) and the `memory_search` result (`embeddingUnavailable` and `warning`). Memory search then matches by text. The Embedding Models page shows the sentence with a link to Providers. The old `isMissingApiKeyError` sentence match is gone.
- Ollama and `local` are unchanged except that memory's `remote.*` fields are gone. A host that was in `remote.baseUrl` now belongs in `models.providers.ollama.baseUrl`, which Ollama embeddings already read. Ollama still reads `OLLAMA_API_KEY`: a local model has no connection to share, which is out of the plan's scope.
- The index's provider key hash is unchanged for OpenAI and Gemini on the registry endpoints, so nothing re-embeds unless the effective provider changes. An install that embedded on an environment-only key now gets no provider, and an install with only Perplexity connected now embeds on Perplexity under "auto".

## Retired settings, and how load handles them

Retired: `agents.defaults.memorySearch.remote.apiKey`, `.baseUrl` and `.headers`, and the same under `agents.list[]`. `remote.batch` stays, since it is behaviour. One owner, `runtime/src/config/retired-memory-search-keys.ts`, is read by every path that must drop them:

- `1p.json`: a rule in `legacy.rules.ts` flags them, and the migration `remove-memory-search-own-provider-settings` in `legacy.migrations.part-3.ts` removes them at boot. The change log names the paths, never a value.
- Per-agent files (`<state>/agents/<id>/agent.json`, the default storage in production): the readers in `config/agent-files.ts` drop them before the strict `AgentEntrySchema` check. Without that, the agent would be skipped as invalid and go missing. The key stays in the file until that agent is next written. The 2026-10-15 agent config-home path rewrite drops them in its own write too.
- Backup restore: `backup/restore-config-merge.ts` drops them from a carried `agents` block, and `backup/apply-entities.ts` from an imported agent. Otherwise an archive from an older build fails the whole config merge on strict validation.
- The secrets registry entries, the runtime collector, the `memory` CLI's secret resolution, the command target lists and the Vault migration's memory env-name special case were removed. Vault items stay.
- Pinned by `config/retired-memory-search-keys.boot.test.ts`, which runs the gateway boot's own read, migrate, write and re-read on a real file, as a plain value, a Vault reference, on the defaults and on an agent.
- Not covered: a retired key inside an `$include`d file is not migrated, since the boot migrates the root. The instance boots through the sanitizer as `CONFIG_SANITIZED` until the include is edited. This is the same for every legacy migration.

## The judge

`runtime/src/judge/service.ts`'s production wiring now takes its connected check, its account (`judgementAccountFor`), its key and its endpoint from the seam. An environment-only key no longer makes a decision provider usable (`judge/service.connection.test.ts`). The service's injected-deps tests are unchanged. `models.purposes` answers embedding and judgement usability from the same seam (`connectionAccess`), and gained the reason `needs-api-key` (the UI's `unusableText` and both `models` tool reason tables have it).

## Voyage

Voyage has a `KNOWN_PROVIDERS` entry with a connect card and `agentConnectableAuth: "api_key"` (no plugin and no chat models, like TypeSafe), plus its family and display name in the UI.

## Left for later phases

- Memory managers resolve their provider once for the process. Connecting a provider after "no embedding provider is connected" takes effect on the next restart or settings change. The admin page's probe reads live state. Phase 2's notice and its skill should say so.
- The seam has no "use" argument. A later phase that serves Player One Provider's transcription through it needs one, so a managed account serves only the use it is for.
- If the agent-file migration runs at the same boot as the legacy migration while `agents.list` is still in `1p.json`, its verify step refuses once and succeeds the next boot (reviewer finding, low).
