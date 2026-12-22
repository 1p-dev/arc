> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Kimi web search takes the connected Kimi API account's key and platform (#850, 2026-09-29)

Lane `{kcw}` (kimi-ctxwindow), branch `lane/kimi-ctxwindow` from `fec6012ae`.

## The defect

`resolveKimiApiKey` in `runtime/extensions/moonshot/src/kimi-web-search-provider.ts` read only `tools.web.search.kimi.apiKey` (or the plugin's `webSearch.apiKey`) and then `MOONSHOT_API_KEY`, and the base URL fell back to `https://api.moonshot.ai/v1` unless `tools.web.search.kimi.baseUrl` said otherwise. A Kimi Open Platform key works only on the platform that issued it, so an operator with a China account connected for chat got a 401 from search, or "missing key" with a message that said the chat connection "does not lend its key to search". Since #812 no web search provider read a connected account at all; Kimi is the first.

## The order now

1. The connected Kimi API account: an `api_key` auth profile for `moonshot` (what `providers.connect` writes), resolved through `resolveApiKeyForProvider` from `player-one/plugin-sdk/provider-auth` with `apiKeyOnly: true` and `allowProviderPlugins: false`, so a vault reference resolves exactly as it does for chat. Only a result with a `profileId` counts; an env key the chat path fell back to is left for step 3. The key goes to that connection's `baseUrl` (`models.providers.moonshot`, which the providers-store overlay fills in), never to the search config's base URL: `api.moonshot.cn/v1` for a China account, `api.moonshot.ai/v1` for an international one or when no connection row exists, and a private proxy's URL for a proxy connection, whose key must never reach Kimi (the same rule `validateKimiProviderCredential` follows at connect time).
2. A dedicated search key, on `tools.web.search.kimi.baseUrl` or the international platform.
3. `MOONSHOT_API_KEY`, the same way, but not when an account is connected and unusable (its vault read threw, or two `models.providers` entries for Moonshot name different hosts). That returns `kimi_account_key_unavailable` with the reason, because after the vault cutover an env fallback would hide the real fault. A dedicated search key still covers it.

The coordinator asked for account first, then the dedicated key; the triage comment on #850 had the dedicated key first. Account first is what fixes an operator who pasted a China key into the search config without a base URL, as the old message told them to, so it stayed. The Moonshot connection lookup (`resolveConfiguredMoonshotProvider`, with its ambiguity rule) moved from `index.ts` to `runtime/extensions/moonshot/configured-provider.ts` so the usage snapshot and search read the same entry.

Not done: web search auto-detect (`hasEntryCredential` in `src/web-search/runtime.ts`) still ignores a connected account, so Kimi is picked automatically only with a search key or `MOONSHOT_API_KEY`; with only an account it has to be the configured provider.

## Traps met on the way

- `runtime/.oxlintrc.json` ignores `extensions/`, so `oxlint --type-aware --type-check extensions/...` checks nothing and exits 0 silently, and `--no-ignore` with a relative path crashes `tsgolint`. A throwaway copy of the config without the `extensions/` entry, passed with `-c`, type-checks extension files (a planted TS2322 was reported).
- `withTrustedWebSearchEndpoint` resolves the host through the SSRF guard before `fetch`, so a test that sends a search to a made-up host fails with `ENOTFOUND` whatever `fetch` is mocked to. The proxy case is tested through `__testing.resolveKimiCredential` instead.
- The commit secret scan flags `apiKey: SOME_CONSTANT` and `const apiKey = auth.profileId ? ...`; mark the line `secret-scan-ok`.

## Current retrieval

- an internal note
