const BUNDLED_WEB_SEARCH_PROVIDER_PLUGIN_IDS = {
  brave: "brave",
  exa: "exa",
  firecrawl: "firecrawl",
  gemini: "google",
  // No grok -> xai mapping: xai web search is intentionally disabled (no
  // register() hook in the xai extension), so grok resolves to no bundled plugin.
  kimi: "moonshot",
  perplexity: "perplexity",
  tavily: "tavily",
} as const satisfies Record<string, string>;

/**
 * The provider whose key the shared slot `tools.web.search.apiKey` holds: Brave's
 * search reads its key there (`getCredentialValue`), where every other provider
 * reads `tools.web.search.<provider>.apiKey`, and the legacy config migration
 * moves it to `plugins.entries.brave.config.webSearch.apiKey`.
 */
export const SHARED_WEB_SEARCH_API_KEY_PROVIDER_ID = "brave";

export function resolveBundledWebSearchPluginId(providerId: string | undefined): string | undefined {
  if (!providerId) {
    return undefined;
  }
  const normalizedProviderId = providerId.trim().toLowerCase();
  if (!(normalizedProviderId in BUNDLED_WEB_SEARCH_PROVIDER_PLUGIN_IDS)) {
    return undefined;
  }
  return BUNDLED_WEB_SEARCH_PROVIDER_PLUGIN_IDS[
    normalizedProviderId as keyof typeof BUNDLED_WEB_SEARCH_PROVIDER_PLUGIN_IDS
  ];
}

/**
 * The web-search providers a bundled plugin serves, by the ids `tools.web.search`
 * names them with (`google` serves `gemini`). Empty for a plugin that serves none
 * needing a key: DuckDuckGo needs no key, and xai's search is switched off.
 */
export function listBundledWebSearchProviderIdsForPlugin(pluginId: string): string[] {
  return Object.entries(BUNDLED_WEB_SEARCH_PROVIDER_PLUGIN_IDS)
    .filter(([, owner]) => owner === pluginId)
    .map(([providerId]) => providerId);
}
