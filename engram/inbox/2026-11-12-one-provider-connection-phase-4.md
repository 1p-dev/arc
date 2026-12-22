---
date: 2026-11-12
kind: decision
tags: [providers, provider-access, web-search, web-fetch, brave, exa, tavily, firecrawl, perplexity, openrouter, kimi, gemini, config, legacy-migration, catalogue]
topic: One provider connection, phase 4 - web search, web fetch's Firecrawl step and the Tavily and Firecrawl tools on the provider's connection, the retired search key settings, and the catalogue's search kind
---

# One provider connection, phase 4: web search on the connection (2026-11-12)

Plan: an internal plan, phase 4. Operator rulings carried: "providers are providers"; no migration, operators re-add; a key in the environment is never used to call a provider, and the Providers page keeps its one-click import (for chat providers).

## How a search gets its key

- A search provider names the provider whose connection it runs on: `WebSearchProviderPlugin.connection` (`runtime/src/plugins/types.ts`). Brave `brave`, Exa `exa`, Tavily `tavily`, Firecrawl `firecrawl`, Gemini `google`, Kimi `moonshot`, Perplexity `perplexity`, OpenRouter's new search `openrouter`, Grok `xai` (still unregistered). DuckDuckGo names none.
- The core resolves it when a search runs (`withConnectionStep` in `runtime/src/web-search/runtime.ts`) through the phase 1 seam and passes `{ apiKey, baseUrl }` to `execute(args, connection)`. A plugin builds its URL from `connectionEndpoint(connection, <its default>)` (`runtime/src/web-search/connection.ts`): the providers store row's `baseUrl`, else `KNOWN_PROVIDERS`. A configured URL is never used, so a connection's key never goes to a host the config chose.
- No connection is an answer, never a throw: `{ error: "provider_not_connected" | "provider_switched_off" | "provider_unavailable" | "provider_needs_api_key", provider, reason, message }`, the message naming the provider and the Providers page. Tavily's and Firecrawl's own tools and web fetch's Firecrawl step use `resolveWebToolConnection` for the same answer. Tavily's and Firecrawl's tools are tool factories offered only while their provider's connection serves (`providerAccessStatus`).
- "Auto": the first provider in `autoDetectOrder` whose connection serves (Brave 10, Gemini 20, Kimi 40, Perplexity 50, OpenRouter 55, Firecrawl 60, Exa 65, Tavily 70), else DuckDuckGo, whose answer then carries a `notice` that no search provider is connected. A `tools.web.search.provider` naming a loaded provider is used connected or not (unconnected answers with the reason); one no plugin serves falls back to auto. This drops the old rule that connecting an account for chat never switches search to a paid provider: connecting Google now makes Gemini grounding the search, as the plan says ("connecting Google once makes Gemini search work").
- Auto is decided live, not frozen in the secrets snapshot: `resolveRuntimeWebTools` (`runtime/src/secrets/runtime-web-tools.ts`) now resolves no secret and keeps only the configured provider and the `WEB_SEARCH_PROVIDER_INVALID_AUTODETECT` warning. `RuntimeWebSearchMetadata` lost `selectedProvider`, `selectedProviderKeySource` and `perplexityTransport`; the web search and web fetch key degradation codes and their startup codes went.

## Perplexity and OpenRouter

The plan's route: Perplexity search runs on the Perplexity connection only, on the Search API (`POST /search` on the connection's host, a trailing `/v1` stripped). The chat-completions path that ran Sonar on an OpenRouter key (da21439acd) moved out of the Perplexity plugin into OpenRouter's own search provider (`runtime/extensions/openrouter/src/openrouter-web-search-provider.ts`), on the OpenRouter connection, with the model `curatedDefaultFor("openrouter", "web-search")` (the existing perplexity/sonar-pro row) or `plugins.entries.openrouter.config.webSearch.model`. `extensions/perplexity/key-isolation.test.ts` pins that an OpenRouter connection never serves Perplexity's chat or search.

## Plugins switched on

A key in the config or the environment used to switch a bundled search plugin on (`hasBundledWebSearchPluginKey`). That reader is gone, and brave, duckduckgo, exa, firecrawl, perplexity and tavily are in `BUNDLED_ENABLED_BY_DEFAULT` (`runtime/src/plugins/config-state.ts`): a search plugin that is on but not connected does nothing, since auto skips it and its extra tools are not offered. The denylist, `entries.<id>.enabled: false` and the allowlist still win.

Follow-up (found by COMPACTION #2: `src/agents/skills.loadworkspaceskillentries.test.ts` red on main from `fe19f587f5`): Tavily is the one default-on search plugin that ships a skill (`extensions/tavily/skills`), so it now loads as an entry on every install. It stays ineligible until `plugins.entries.tavily.enabled` is set (its `requires.config`), which is now a stale gate: the skill should follow the Tavily connection, as its tools do, but no skill requirement can read a connection yet. Skill lists show it as ineligible meanwhile. The test now isolates its empty case with `plugins.enabled: false` and pins that the Tavily skill comes with its plugin.

## Retired settings, and how load handles them

One owner, `runtime/src/config/retired-web-search-keys.ts` (`RETIRED_WEB_SEARCH_KEY_PATHS`, 33 paths): `tools.web.search.apiKey`; `tools.web.search.<brave|firecrawl|gemini|grok|kimi>.apiKey` and `.baseUrl`; `tools.web.search.perplexity.apiKey`, `.baseUrl` and `.model`; `tools.web.fetch.firecrawl.apiKey` and `.baseUrl`; `plugins.entries.<brave|exa|tavily|firecrawl|google|xai|moonshot>.config.webSearch.apiKey` and `.baseUrl`; `plugins.entries.perplexity.config.webSearch.apiKey`, `.baseUrl` and `.model`.

- `1p.json`: one legacy rule per retired path (a block-level rule path would let the sanitizer drop a whole `plugins.entries`), and a migration in `legacy.migrations.part-3.ts` that removes them and logs the path, never the value. The validation-time normaliser (`legacy-web-search.ts`) never carries a retired key into a plugin's config, so the rule can name it where it was written; model, mode and inlineCitations still move.
- Backup restore: `backup/restore-config-merge.ts` drops them from a carried `tools` and `plugins` block. Agent files cannot carry `tools.web`.
- The secrets registry entries, the Vault migration's `WEB_SEARCH_BINDINGS`, the CLI's web secret targets, the audit's key reads and the `webSearchEnvVars` manifest field with its generated list went. Vault items stay.
- Phase 2's re-add capture reads them (`provider-readd-record.ts`, purpose `web-search`), and the check also flags a configured search provider whose connection cannot serve (`savedSearchProviderFindings`). The `providers-readd` skill covers them.
- Pinned by `config/retired-web-search-keys.boot.test.ts` (the boot's read, migrate, write and re-read on a real file, plain values and Vault references, both sides).
- `$include`d files are not migrated, as for every legacy migration.

## Environment keys

The search plugins' manifests declare no `providerAuthEnvVars` any more (brave, exa, tavily, firecrawl), so no lookup returns `BRAVE_API_KEY` and its kin as a key. They stay on the child-process scrub lists (`SEARCH_PROVIDER_SCRUB_ENV_VARS` in `runtime/src/secrets/provider-env-vars.ts`), found by the review lane when the manifest change took them off. Their rotation names (`BRAVE_API_KEYS`, `BRAVE_API_KEY_*`) are no longer scrubbed. `BRAVE_API_KEY` left `ops/deploy/docker-compose.yml` and the env examples.

## Providers and the catalogue

- Brave Search, Exa, Tavily and Firecrawl are `KNOWN_PROVIDERS` entries with generic connect cards and `agentConnectableAuth: "api_key"`, no `envVars` and no logo (`PROVIDERS_WITHOUT_LOGO` in the UI).
- Catalogue revision 213 (MODEL CATALOGUE [NOV] gave 211; phase 3 took 212 first, so this is one above main): a new kind `search` (its purpose `search`, apart from the chat purpose `web-search`) whose rows carry the common fields, and a price field `perThousandRequests`. New files brave, exa, tavily, firecrawl (`"models": []` and a search block) at the end of the index's providers, and search blocks in moonshot (search_pro, search) and perplexity (search). Older runtimes drop the unknown block on the lenient read and have no `KNOWN_PROVIDERS` entry for the four, so nothing lists them there. The prices are unverified; MODEL CATALOGUE checks them against each provider's page before publishing.
- `catalogue-holder.ts` loads the search block; `provider-offers.ts` counts it as web search, so the cards say so.
- `models.purposes` answers each search provider from the seam on its connection; the `no-key` reason stays for voice only, until phase 6. A search provider with no rows is named by its connection's provider with its search id as `settingId` (Kimi is `moonshot`/`kimi`, never mistaken for Kimi Code's `kimi`).

## Left for later phases

- Grok search is ported to the xAI connection and still not registered (the earlier decision not to expose Grok's metered server-side tools). Registering it is one line in `extensions/xai/index.ts` and its id in the bundled lists.
- A self-hosted Firecrawl or a proxy needs a store-row `baseUrl` on the Firecrawl connection; the generic card cannot set one.
- The extensions repeat their providers' default base URLs (they cannot import `KNOWN_PROVIDERS`); a parity test would pin them.
- `runtime/scripts/firecrawl-compare.ts`, a dev script, still reads `FIRECRAWL_API_KEY`.
- Phase 7's guard test should cover `runtime/extensions/*` search code too.
