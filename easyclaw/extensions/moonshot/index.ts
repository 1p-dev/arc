import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { normalizeProviderId, type ModelProviderConfig } from "openclaw/plugin-sdk/provider-models";
import {
  createMoonshotThinkingWrapper,
  resolveMoonshotThinkingType,
} from "openclaw/plugin-sdk/provider-stream";
import { fetchMoonshotUsage } from "openclaw/plugin-sdk/provider-usage";
import { moonshotMediaUnderstandingProvider } from "./media-understanding-provider.js";
import {
  applyMoonshotConfig,
  applyMoonshotConfigCn,
  MOONSHOT_DEFAULT_MODEL_REF,
} from "./onboard.js";
import { buildMoonshotProvider, MOONSHOT_BASE_URL } from "./provider-catalog.js";
import { createKimiWebSearchProvider } from "./src/kimi-web-search-provider.js";

const PROVIDER_ID = "moonshot";

function normalizedBaseUrl(baseUrl: string | undefined): string {
  const candidate = baseUrl?.trim() || MOONSHOT_BASE_URL;
  try {
    const url = new URL(candidate);
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url.toString();
  } catch {
    return candidate;
  }
}

function resolveConfiguredMoonshotProvider(
  configProviders: Record<string, ModelProviderConfig> | undefined,
): { ambiguous: boolean; provider?: ModelProviderConfig } {
  if (!configProviders) {
    return { ambiguous: false };
  }
  const matches = Object.entries(configProviders).filter(
    ([id]) => normalizeProviderId(id) === PROVIDER_ID,
  );
  if (new Set(matches.map(([, provider]) => normalizedBaseUrl(provider.baseUrl))).size > 1) {
    return { ambiguous: true };
  }
  return {
    ambiguous: false,
    provider: matches.find(([id]) => id === PROVIDER_ID)?.[1] ?? matches[0]?.[1],
  };
}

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
        defaultModel: MOONSHOT_DEFAULT_MODEL_REF,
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
        defaultModel: MOONSHOT_DEFAULT_MODEL_REF,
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
    resolveUsageAuth: (ctx) => {
      const apiKey = ctx.resolveApiKeyFromConfigAndStore({
        providerIds: [PROVIDER_ID],
        envDirect: [ctx.env.MOONSHOT_API_KEY],
      });
      return apiKey ? { token: apiKey } : null;
    },
    fetchUsageSnapshot: async (ctx) => {
      const configured = resolveConfiguredMoonshotProvider(ctx.config.models?.providers);
      if (configured.ambiguous) {
        return { provider: "moonshot", displayName: "Kimi API", windows: [] };
      }
      return await fetchMoonshotUsage(
        ctx.token,
        configured.provider?.baseUrl,
        ctx.timeoutMs,
        ctx.fetchFn,
      );
    },
    wrapStreamFn: (ctx) => {
      const thinkingType = resolveMoonshotThinkingType({
        configuredThinking: ctx.extraParams?.thinking,
        thinkingLevel: ctx.thinkingLevel,
      });
      return createMoonshotThinkingWrapper(ctx.streamFn, thinkingType);
    },
  },
  register(api) {
    api.registerMediaUnderstandingProvider(moonshotMediaUnderstandingProvider);
    api.registerWebSearchProvider(createKimiWebSearchProvider());
  },
});
