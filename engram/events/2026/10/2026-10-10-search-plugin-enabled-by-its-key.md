> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A bundled web-search plugin with a key switches itself on

Date: 2026-10-10. Subject: web search, bundled plugins, plugin enable state, Vault keys. Lane `search-plugin-autoenable`, commits `9d1455837` (behaviour) and `4505d9281` (warning).

## Symptom

On dev-host Brave stayed off with a valid key shared through the Vault for all agents and projects, until an operator set `plugins.entries.brave.enabled` by hand. Meanwhile the search tool fell back to DuckDuckGo (bot challenge) and then to Gemini without a key.

## Cause

Bundled web-search plugins (brave, exa, tavily, perplexity, firecrawl) are not in `BUNDLED_ENABLED_BY_DEFAULT` and declare no `enabledByDefault`, so `resolveEnableState` answers "bundled (disabled by default)" unless something switches them on. Two views decide whether a plugin is on:

- The gateway loader (`loadPlayerOnePlugins`), which builds the active registry. `runWebSearch` prefers that registry (`preferRuntimeProviders`), so a plugin the loader keeps off cannot search.
- The search resolution (`resolveBundledWebSearchResolutionConfig`), which applies `withBundledPluginEnablementCompat`: every bundled web-search plugin with NO entry under `plugins.entries` is treated as enabled.

The Vault-shaped config `plugins.entries.brave = { config: { webSearch: { apiKey: <vault ref> } } }` defeats the compat (an entry exists) and carries no `enabled`, so the key itself kept the plugin off in both views. The legacy `tools.web.search.*` migration (`config/legacy-web-search.ts`) does set `enabled: true` when it moves a key, but the Vault path does not.

## Fix

`resolveEffectiveEnableState` (`runtime/src/plugins/config-state.ts`) switches a bundled plugin on, reason `"enabled by its key"`, when it is off only by its default and `hasBundledWebSearchPluginKey` finds its key where the search tool reads one: `plugins.entries.<id>.config.webSearch.apiKey` (key or Vault ref, unresolved), `tools.web.search.<provider>.apiKey` plus Brave's shared `tools.web.search.apiKey`, or the env var from `bundled-provider-auth-env-vars.generated.ts`. Deny, `entries.<id>.enabled: false`, `plugins.enabled: false` and an allowlist that omits the plugin still win (a key does not lift the allowlist, unlike `channels.<id>.enabled` for channels; operator to confirm). Auto-detect order is unchanged. `resolveEffectiveEnableState` takes an optional `env`; the loader, validation and the bundled provider list pass theirs.

`WEB_SEARCH_PROVIDER_INVALID_AUTODETECT` now names the cause when `tools.web.search.provider` names a bundled provider whose plugin is off: "the brave plugin is disabled; set plugins.entries.brave.enabled or share its key", or the setting that switches it off (`plugins.deny`, `entries.<id>.enabled: false`, `plugins.enabled: false`). Helper: `describeDisabledBundledWebSearchPlugin` in `web-search-providers.shared.ts`.

## Things a future agent must know

- The key check restates where providers read keys, because `config-state.ts` sits in the Vault seam's import graph and cannot load the provider extensions. `web-search-providers.test.ts` ("reads a key wherever the search tool does") pins it against every bundled provider's own `getConfiguredCredentialValue`, `getCredentialValue` and `envVars`. A new bundled web-search provider must be added to `BUNDLED_WEB_SEARCH_PROVIDER_PLUGIN_IDS` (`bundled-web-search-provider-ids.ts`), or that test fails.
- The Vault seam budget (`runtime/src/plugin-sdk/budgets/vault.json`) went 3,543 to 3,544 for `bundled-web-search-provider-ids.ts`. Any new import from `config-state.ts` lands in that graph.
- The loader's generation cache key covers `plugins.*` only, not `tools.web.search` or the environment (the same gap `channels.<id>.enabled` has).
- Not verified live on dev-host; no deploy from the lane.

## Current retrieval

- an internal note (web search: a key alone must switch its bundled plugin on)
