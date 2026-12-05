import type { StreamFn } from "@earendil-works/pi-agent-core";
import { definePluginEntry, type ProviderRuntimeModel } from "player-one/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "player-one/plugin-sdk/provider-auth-api-key";
import { applyXaiModelCompat } from "player-one/plugin-sdk/provider-models";
import { isProxyReasoningUnsupported } from "player-one/plugin-sdk/provider-stream";
import { applyOpenrouterConfig, openrouterDefaultModelRef } from "./onboard.js";
import { buildOpenrouterProvider, OPENROUTER_PROVIDER_ID } from "./provider-catalog.js";
import { createOpenRouterWebSearchProvider } from "./src/openrouter-web-search-provider.js";
import { createOpenRouterSystemCacheWrapper, createOpenRouterWrapper } from "./stream.js";

/**
 * pi 0.82 widens Model<Api>["compat"] to a union of per-API compat shapes, so
 * the runtime model no longer satisfies applyXaiModelCompat's constraint
 * directly; intersect it with the helper's parameter type for the call.
 */
type XaiCompatModel = ProviderRuntimeModel & Parameters<typeof applyXaiModelCompat>[0];

// OpenRouter's vendor namespaces, not model ids. OpenRouter names every model
// `<vendor>/<model>`, and these rules key on the vendor half only, so each
// covers every current and future model of that vendor on OpenRouter. Which
// models exist is the catalogue's business: these
// only say how OpenRouter serves a vendor.
//   - Cache-TTL eligible: the vendors whose OpenRouter endpoints honour cache
//     markers.
//   - `x-ai/`: xAI's wire compat, and no reasoning injection.
const OPENROUTER_XAI_VENDOR_PREFIX = "x-ai/";

function injectOpenRouterRouting(
  baseStreamFn: StreamFn | undefined,
  providerRouting?: Record<string, unknown>,
): StreamFn | undefined {
  if (!providerRouting) {
    return baseStreamFn;
  }
  return (model, context, options) =>
    (
      baseStreamFn ??
      ((nextModel, nextContext, nextOptions) => {
        throw new Error(`OpenRouter routing wrapper requires an underlying streamFn for ${String(nextModel.id)}.`);
      })
    )(
      {
        ...model,
        compat: { ...model.compat, openRouterRouting: providerRouting },
      } as typeof model,
      context,
      options,
    );
}

function isXaiOpenRouterModel(modelId: string): boolean {
  return modelId.trim().toLowerCase().startsWith(OPENROUTER_XAI_VENDOR_PREFIX);
}

export default definePluginEntry({
  id: "openrouter",
  name: "OpenRouter Provider",
  description: "Bundled OpenRouter provider plugin",
  register(api) {
    api.registerProvider({
      id: OPENROUTER_PROVIDER_ID,
      label: "OpenRouter",
      docsPath: "/providers/models",
      envVars: ["OPENROUTER_API_KEY"],
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: OPENROUTER_PROVIDER_ID,
          methodId: "api-key",
          label: "OpenRouter API key",
          hint: "API key",
          optionKey: "openrouterApiKey",
          flagName: "--openrouter-api-key",
          envVar: "OPENROUTER_API_KEY",
          promptMessage: "Enter OpenRouter API key",
          defaultModel: openrouterDefaultModelRef,
          expectedProviders: ["openrouter"],
          applyConfig: (cfg) => applyOpenrouterConfig(cfg),
          wizard: {
            choiceId: "openrouter-api-key",
            choiceLabel: "OpenRouter API key",
            groupId: "openrouter",
            groupLabel: "OpenRouter",
            groupHint: "API key",
          },
        }),
      ],
      catalog: {
        order: "simple",
        run: async (ctx) => {
          const apiKey = ctx.resolveProviderApiKey(OPENROUTER_PROVIDER_ID).apiKey;
          if (!apiKey) {
            return null;
          }
          return {
            provider: {
              ...buildOpenrouterProvider(),
              apiKey,
            },
          };
        },
      },
      capabilities: {
        openAiCompatTurnValidation: false,
        geminiThoughtSignatureSanitization: true,
        geminiThoughtSignatureModelHints: ["gemini"],
        promptCachePolicy: "openrouter-claude",
      },
      normalizeResolvedModel: ({ modelId, model }) =>
        isXaiOpenRouterModel(modelId) ? applyXaiModelCompat(model as XaiCompatModel) : undefined,
      wrapStreamFn: (ctx) => {
        let streamFn = ctx.streamFn;
        // A row pins its maker's endpoint through `params.provider`, which
        // reaches here as extraParams (openrouter.jsonc).
        const providerRouting =
          ctx.extraParams?.provider != null && typeof ctx.extraParams.provider === "object"
            ? (ctx.extraParams.provider as Record<string, unknown>)
            : undefined;
        if (providerRouting) {
          streamFn = injectOpenRouterRouting(streamFn, providerRouting);
        }
        const openRouterThinkingLevel = isProxyReasoningUnsupported(ctx.modelId) ? undefined : ctx.thinkingLevel;
        streamFn = createOpenRouterWrapper(streamFn, openRouterThinkingLevel);
        streamFn = createOpenRouterSystemCacheWrapper(streamFn);
        return streamFn;
      },
      // OpenRouter's OAuth sign-in yields a long-lived API key rather than a
      // rotating token pair, so refresh returns only the token fields unchanged.
      refreshOAuth: async (cred) => ({
        access: cred.access,
        refresh: cred.refresh,
        expires: cred.expires,
      }),
    });
    api.registerWebSearchProvider(createOpenRouterWebSearchProvider());
  },
});
