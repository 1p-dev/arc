---
created: 2026-03-24
updated: 2026-03-24
---

# xAI Provider Workaround (Resolved)

Historical UI-side workarounds for xAI provider support before the runtime
bundled the extension. Do not recreate them.

## Problem

The xAI extension (`extensions/xai/`) cannot be cherry-picked onto the earlier fork branch. It imports `defineSingleProviderPluginEntry`, `createDefaultModelsPresetAppliers`, `createToolStreamWrapper` -- none of which existed on that branch. These were introduced in a 198-file `src/plugins/` refactor. Must wait for next release to rebase.

## Root cause (2026-03-24)

Gateway `onboard.status` WebSocket RPC does NOT report env-var-only provider plugins. The bundled xAI extension loads silently (no log output), detects `XAI_API_KEY` from `process.env`, CLI `models status` confirms detection -- but `onboard.status` omits it entirely. OAuth-based providers appear because they have auth profiles; env-var-only providers only appear if the UI has a separate detection path. Google Gemini works because `PROVIDER_ALIASES` in `useConnectedModels` includes `google -> gemini, google-vertex`. xAI has no such alias chain.

Dead ends investigated: symlinking `dist/extensions/xai/`, `entry: "index.js"` in manifest, manual auth profile, `@openclaw/provider-grok` npm package.

## Workaround (3 files)

All marked "REMOVE when Player One includes the xAI extension".

### 1. ProviderSetupScreen -- `modelsProvider` config
`handleSaveKey` writes `models.providers.xai` entry with key, base URL, and model list directly into gateway config via `config.patch`. Bypasses the missing extension onboarding. `env.vars.XAI_API_KEY` still written for forward compatibility.

### 2. ProvidersSection -- custom provider detection
`loadProviders` fetches `config.get` and checks `config.models.providers` for entries not in `onboard.status`. Synthesises `ProviderInfo` for each.

### 3. useConnectedModels -- model picker detection
Same `config.get` + `config.models.providers` check so custom provider models appear in the model picker dropdown.

## Gateway API gotchas

- **`config.get` shape**: call with `{}` (no params). Returns `{ config: { ... }, hash: "..." }`. The `{ key: "..." }` parameter is not supported on v2026.3.13-mod. Access nested values via `payload.config.models.providers`.
- **`env.vars` not injected**: gateway does NOT inject `env.vars` config entries into the real process environment. `onboard.status` checks actual env vars, making `env.vars`-only keys invisible. The `models.providers` approach sidesteps this.

## Custom provider generalisation (2026-03-24)

The same `models.providers` + `config.patch` pattern was generalised into a "Custom provider" form in ProviderSetupScreen. Users can add any OpenAI-compatible provider by supplying a name (slugified to config key), base URL, API key, and model ID. Commit: `a521273`.

## Resolution (2026-03-24)

**Resolved.** xAI is a bundled runtime provider. The `modelsProvider`
workaround was removed from all three UI files (ProviderSetupScreen,
ProvidersSection and hooks.ts); xAI remains a standard API-key provider in
onboarding.

The custom provider form is kept -- it serves any OpenAI-compatible endpoint and is not xAI-specific.

## Commits

- `4cb146b` -- xAI in primary provider setup, modelsProvider workaround, useConnectedModels detection
- `974ac4b` -- ProvidersSection detection fix, config.get shape fix
- `a521273` -- custom provider setup form

## History
- 2026-03-24: Created -- UI-side workarounds for xAI on an earlier fork (v2026.3.13-mod)
- 2026-03-24: Resolved -- bundled xAI extension made the workaround unnecessary.
