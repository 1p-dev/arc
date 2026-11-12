import { defineSingleProviderPluginEntry } from "player-one/plugin-sdk/provider-entry";
import { applyPerplexityConfig, perplexityDefaultModelRef } from "./onboard.js";
import { buildPerplexityProvider, PERPLEXITY_PROVIDER_ID } from "./provider-catalog.js";
import { createPerplexityWebSearchProvider } from "./src/perplexity-web-search-provider.js";

// One plugin, two registrations: the chat provider (Perplexity's Agent API, a
// Perplexity key only) and the web-search provider (the Search API), which runs
// on the Perplexity connection only. An OpenRouter key serves neither: Sonar on
// an OpenRouter key is OpenRouter's own search provider (extensions/openrouter).
export default defineSingleProviderPluginEntry({
  id: PERPLEXITY_PROVIDER_ID,
  name: "Perplexity Plugin",
  description: "Bundled Perplexity plugin",
  provider: {
    label: "Perplexity",
    docsPath: "/providers/perplexity",
    auth: [
      {
        methodId: "api-key",
        label: "Perplexity API key",
        hint: "Kimi K3, GLM 5.3 and more, billed per token",
        optionKey: "perplexityApiKey",
        flagName: "--perplexity-api-key",
        envVar: "PERPLEXITY_API_KEY",
        promptMessage: "Enter Perplexity API key",
        defaultModel: perplexityDefaultModelRef,
        applyConfig: (cfg) => applyPerplexityConfig(cfg),
        noteMessage: [
          "Perplexity's Agent API serves Kimi K3, GLM 5.3, DeepSeek V4 Pro, Sonar and more, billed per token.",
          "Get your API key at: https://console.perplexity.ai/project/keys",
        ].join("\n"),
        noteTitle: "Perplexity",
        wizard: {
          groupLabel: "Perplexity",
        },
      },
    ],
    catalog: {
      buildProvider: buildPerplexityProvider,
    },
  },
  register(api) {
    api.registerWebSearchProvider(createPerplexityWebSearchProvider());
  },
});
