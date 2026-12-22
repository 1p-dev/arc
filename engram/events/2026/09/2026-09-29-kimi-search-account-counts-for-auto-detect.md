> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A connected Kimi API account counts as Kimi's search key, but never picks the search provider (#850, 2026-09-29)

Lane `{ksa}` (kimi-search-account), branch `lane/kimi-search-account` from `00ab4dce0`. Follow-up to 768cc5252, which made the Kimi search itself use the connected account.

## The defect

The v0.3.275 live check on dev-host found `models.purposes` answering `kimi: usable:false, reason:"no-key"` with a Kimi API account connected. `hasWebSearchProviderCredential` in `runtime/src/web-search/runtime.ts` read only config and environment keys.

## The fix

- `WebSearchProviderPlugin.hasConnectedAccount?(config)` (`runtime/src/plugins/types.ts`): whether a connected provider account gives the provider a key. Kimi implements it with `isKimiApiAccountConnected`, the same test its search makes before reading the account (an `api_key` auth profile for `moonshot`), so the check and the search cannot disagree.
- `hasWebSearchProviderCredential` counts it (a throwing hook counts as none), so `models.purposes` reports Kimi search as usable and Settings shows it ready. `tools.web.search.provider: "kimi"` then searches on the account's key and platform with no search key set.
- The hook is synchronous and does not resolve the key. `resolveApiKeyForProvider` is async, and `hasWebSearchProviderCredential` and `modelPurposesPayload` are sync. A connected account whose key cannot be read still counts; the search then returns `kimi_account_key_unavailable` with the reason, the same stance as a configured vault reference, which also counts without being resolved.

## Operator ruling: an account never auto-selects

The lane's first commit (15de093e8) also added an auto-detect tier: with no provider configured and no explicit search key anywhere, pick the first provider a connected account gives a key. On dev-host that would have switched search from DuckDuckGo to Kimi (paid: Pro $0.003 a call). The operator ruled it out: a connected account must never make a paid provider the automatic web-search choice, because that is a silent switch to a paid service. 8c6a515e9 removed the tier from both auto-detect paths (`resolveWebSearchProviderId` and `resolveRuntimeWebTools`).

Auto-detect is: a configured `tools.web.search.provider`; else the first provider with an explicit search key (config, vault reference or environment variable) in auto-detect order; else the keyless provider (DuckDuckGo). "Keyed" (the credential check) and "picked" (auto-detect) are deliberately different questions: an account makes Kimi keyed, only the operator's `provider` setting picks it.

## Same gap, not fixed

- Gemini: a connected Google account holds a Gemini API key, but `resolveGeminiApiKey` reads only `tools.web.search.gemini.apiKey` and `GEMINI_API_KEY`.
- Perplexity: accepts `OPENROUTER_API_KEY`, but not a connected OpenRouter account.
Both need their search to read the account first (as 768cc5252 did for Kimi) before the hook can be set; setting it alone would report a key the search does not use. xAI registers no search provider; Brave, Exa, Tavily and Firecrawl have no chat account.

## Traps

- The Kimi provider file had two findings under type-aware lint (`.sort` on a fresh array, a no-op `as Record<string, unknown>`), invisible to CI because `extensions/` is in `.oxlintrc.json`'s `ignorePatterns`. Fixed in 15de093e8. The throwaway-config method from the #850 lane (copy without the `extensions/` line, pass with `-c`, delete it) still works; a clean run prints nothing and exits 0.
- The secret scan flags `apiKey: "pplx-config-key"` and `{ PERPLEXITY_API_KEY: "pplx-env-key" }` in tests even with `pragma: allowlist secret`; it needs `secret-scan-ok` on the line.

## To verify live

On an instance with a Kimi API account connected and no search key: `models.purposes` answers Kimi search `usable: true`, and `active` stays DuckDuckGo. Then, with `tools.web.search.provider: "kimi"` on a test instance, one `web_search` runs on Kimi with the account's key.

## Current retrieval

- an internal note
