import { defineSingleProviderPluginEntry } from "player-one/plugin-sdk/provider-entry";
import { createMoonshotThinkingWrapper, resolveMoonshotThinkingType } from "player-one/plugin-sdk/provider-stream";
import { MOONSHOT_PROVIDER_ID as PROVIDER_ID, resolveConfiguredMoonshotProvider } from "./configured-provider.js";
import { validateMoonshotCredential } from "./credential-validation.js";
import { moonshotMediaUnderstandingProvider } from "./media-understanding-provider.js";
import { applyMoonshotConfig, applyMoonshotConfigCn } from "./onboard.js";
import { buildMoonshotProvider, moonshotDefaultModelRef } from "./provider-catalog.js";
import { createKimiWebSearchProvider } from "./src/kimi-web-search-provider.js";
import { fetchMoonshotUsage } from "./usage.js";

export default defineSingleProviderPluginEntry({
  id: PROVIDER_ID,
  name: "Kimi API Provider",
  description: "Bundled Kimi Open Platform provider plugin",
  provider: {
    label: "Kimi API",
    docsPath: "/providers/moonshot",
    auth: [
      {
        methodId: "api-key",
        label: "Kimi API key (.ai)",
        hint: "Pay as you go through the Kimi Open Platform",
        optionKey: "moonshotApiKey",
        flagName: "--moonshot-api-key",
        envVar: "MOONSHOT_API_KEY",
        promptMessage: "Enter Kimi API key",
        defaultModel: moonshotDefaultModelRef,
        applyConfig: (cfg) => applyMoonshotConfig(cfg),
        wizard: {
          groupLabel: "Kimi API",
        },
      },
      {
        methodId: "api-key-cn",
        label: "Kimi API key (.cn)",
        hint: "Pay as you go through the Kimi Open Platform",
        optionKey: "moonshotApiKey",
        flagName: "--moonshot-api-key",
        envVar: "MOONSHOT_API_KEY",
        promptMessage: "Enter Kimi API key (.cn)",
        defaultModel: moonshotDefaultModelRef,
        applyConfig: (cfg) => applyMoonshotConfigCn(cfg),
        wizard: {
          groupLabel: "Kimi API",
        },
      },
    ],
    catalog: {
      buildProvider: buildMoonshotProvider,
      allowExplicitBaseUrl: true,
    },
    usage: { authMode: "api-key", cooldownMeter: false },
    resolveUsageAuth: (ctx) => {
      const providerIds = [PROVIDER_ID];
      if (ctx.resolveApiKey) {
        return ctx.resolveApiKey({ providerIds }).then((apiKey) => (apiKey ? { token: apiKey } : null));
      }
      const apiKey = ctx.resolveApiKeyFromConfigAndStore({
        providerIds,
      });
      return apiKey ? { token: apiKey } : null;
    },
    fetchUsageSnapshot: async (ctx) => {
      const configured = resolveConfiguredMoonshotProvider(ctx.config.models?.providers);
      if (configured.ambiguous) {
        return { provider: "moonshot", displayName: "Kimi API", windows: [] };
      }
      return await fetchMoonshotUsage(ctx.token, configured.provider?.baseUrl, ctx.timeoutMs, ctx.fetchFn);
    },
    capabilities: {
      openAiPayloadNormalizationMode: "moonshot-thinking",
      promptCachePolicy: { kind: "fixed", ms: 5 * 60_000 },
    },
    wrapStreamFn: (ctx) => {
      const thinkingType = resolveMoonshotThinkingType({
        configuredThinking: ctx.extraParams?.thinking,
        thinkingLevel: ctx.thinkingLevel,
      });
      return createMoonshotThinkingWrapper(ctx.streamFn, thinkingType);
    },
    ...({
      validateCredential: ({ apiKey, baseUrl }: { apiKey: string; baseUrl?: string }) =>
        validateMoonshotCredential({ apiKey, baseUrl }),
    } as Record<string, unknown>),
  },
  register(api) {
    api.registerMediaUnderstandingProvider(moonshotMediaUnderstandingProvider);
    api.registerWebSearchProvider(createKimiWebSearchProvider());
  },
});
