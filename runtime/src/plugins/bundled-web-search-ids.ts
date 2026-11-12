export const BUNDLED_WEB_SEARCH_PLUGIN_IDS = [
  "brave",
  "duckduckgo",
  "exa",
  "firecrawl",
  "google",
  "moonshot",
  "openrouter",
  "perplexity",
  "tavily",
  // NOTE: no "xai" -- the xai extension intentionally ships no web-search
  // register() hook (Player One does not expose Grok's metered server-side tools), so
  // it registers zero web-search providers. Keeping it out of this list keeps the
  // resolver-derived ids in parity with the runtime registry.
] as const;

export function listBundledWebSearchPluginIds(): string[] {
  return [...BUNDLED_WEB_SEARCH_PLUGIN_IDS];
}
