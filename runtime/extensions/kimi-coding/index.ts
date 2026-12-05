import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "player-one/plugin-sdk/provider-auth";
import { normalizeProviderId, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";
import { isRecord } from "player-one/plugin-sdk/text-runtime";
import { validateKimiCodeCredential } from "./credential-validation.js";
import { refreshKimiCodingOAuthCredential } from "./oauth-refresh.js";
import { applyKimiCodeConfig } from "./onboard.js";
import { buildKimiCodingProvider, KIMI_BASE_URL, kimiCodingDefaultModelRef } from "./provider-catalog.js";
import { fetchKimiCodeUsage } from "./usage.js";

const PLUGIN_ID = "kimi";
const PROVIDER_ID = "kimi";

function normalizedBaseUrl(baseUrl: string | undefined): string {
  const candidate = baseUrl?.trim() || KIMI_BASE_URL;
  try {
    const url = new URL(candidate);
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url.toString();
  } catch {
    return candidate;
  }
}

function resolveConfiguredKimiProvider(configProviders: Record<string, ModelProviderConfig> | undefined): {
  ambiguous: boolean;
  provider?: ModelProviderConfig;
} {
  if (!configProviders) {
    return { ambiguous: false };
  }
  const matches = Object.entries(configProviders).filter(([id]) => normalizeProviderId(id) === PROVIDER_ID);
  if (new Set(matches.map(([, provider]) => normalizedBaseUrl(provider.baseUrl))).size > 1) {
    return { ambiguous: true };
  }
  return {
    ambiguous: false,
    provider: matches.find(([id]) => id === PROVIDER_ID)?.[1] ?? matches[0]?.[1],
  };
}

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "Kimi Code Provider",
  description: "Bundled Kimi Code membership provider plugin",
  register(api) {
    api.registerProvider({
      id: PROVIDER_ID,
      label: "Kimi Code",
      aliases: ["kimi-code", "kimi-coding"],
      docsPath: "/providers/moonshot",
      envVars: ["KIMI_API_KEY", "KIMICODE_API_KEY"],
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: PROVIDER_ID,
          methodId: "api-key",
          label: "Kimi Code API key",
          hint: "Uses your Kimi membership allowance",
          optionKey: "kimiCodeApiKey",
          flagName: "--kimi-code-api-key",
          envVar: "KIMI_API_KEY",
          promptMessage: "Enter Kimi Code API key",
          defaultModel: kimiCodingDefaultModelRef,
          expectedProviders: ["kimi", "kimi-code", "kimi-coding"],
          applyConfig: (cfg) => applyKimiCodeConfig(cfg),
          noteMessage: [
            "Kimi Code uses a dedicated coding endpoint and membership API key.",
            "Create your API key at: https://www.kimi.com/code/console",
          ].join("\n"),
          noteTitle: "Kimi Code",
          wizard: {
            choiceId: "kimi-code-api-key",
            choiceLabel: "Kimi Code API key",
            groupId: "kimi-code",
            groupLabel: "Kimi Code",
            groupHint: "Kimi membership allowance",
          },
        }),
      ],
      catalog: {
        order: "simple",
        run: async (ctx) => {
          const apiKey = ctx.resolveProviderApiKey(PROVIDER_ID).apiKey;
          if (!apiKey) {
            return null;
          }
          // Honor explicit config under the canonical id OR the legacy alias
          // keys this plugin advertises -- an operator override written as
          // "kimi-code" / "kimi-coding" must not be silently ignored.
          const configProviders = ctx.config.models?.providers;
          const configured = resolveConfiguredKimiProvider(configProviders);
          if (configured.ambiguous) {
            return null;
          }
          const explicitProvider = configured.provider;
          const builtInProvider = buildKimiCodingProvider();
          const explicitBaseUrl = typeof explicitProvider?.baseUrl === "string" ? explicitProvider.baseUrl.trim() : "";
          const explicitHeaders = isRecord(explicitProvider?.headers) ? explicitProvider.headers : undefined;
          return {
            provider: {
              ...builtInProvider,
              ...(explicitBaseUrl ? { baseUrl: explicitBaseUrl } : {}),
              ...(explicitHeaders
                ? {
                    headers: {
                      ...builtInProvider.headers,
                      ...explicitHeaders,
                    },
                  }
                : {}),
              apiKey,
            },
          };
        },
      },
      usage: { authMode: "api-key" },
      resolveUsageAuth: (ctx) => {
        const providerIds = [PROVIDER_ID, "kimi-code", "kimi-coding"];
        if (ctx.resolveApiKey) {
          return ctx.resolveApiKey({ providerIds }).then((apiKey) => (apiKey ? { token: apiKey } : null));
        }
        const apiKey = ctx.resolveApiKeyFromConfigAndStore({
          providerIds,
        });
        return apiKey ? { token: apiKey } : null;
      },
      fetchUsageSnapshot: async (ctx) => {
        const configured = resolveConfiguredKimiProvider(ctx.config.models?.providers);
        if (configured.ambiguous) {
          return { provider: "kimi", displayName: "Kimi Code", windows: [] };
        }
        return await fetchKimiCodeUsage(ctx.token, configured.provider?.baseUrl, ctx.timeoutMs, ctx.fetchFn);
      },
      capabilities: {
        preserveAnthropicThinkingSignatures: false,
        repairMalformedAnthropicToolCallArguments: true,
      },
      // A Kimi Code membership key is in the Kimi Code CLI's own account pool by itself, as a Claude sign-in is in
      // Claude Code's (Frank, 2026-11-17 and 2026-11-18).
      familyHarnesses: ["kimi"],
      refreshOAuth: refreshKimiCodingOAuthCredential,
      ...({
        validateCredential: ({ apiKey, baseUrl }: { apiKey: string; baseUrl?: string }) =>
          validateKimiCodeCredential({ apiKey, baseUrl }),
      } as Record<string, unknown>),
    });
  },
});
