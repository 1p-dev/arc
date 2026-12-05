import type { ProviderRuntimeModel } from "player-one/plugin-sdk/core";
import { defineSingleProviderPluginEntry } from "player-one/plugin-sdk/provider-entry";
import { applyXaiModelCompat } from "player-one/plugin-sdk/provider-models";
import { createToolStreamWrapper } from "player-one/plugin-sdk/provider-stream";
import { xaiDefaultModelRef } from "./model-definitions.js";
import { applyXaiConfig } from "./onboard.js";
import { buildXaiProvider } from "./provider-catalog.js";
import { resolveXaiCatalogueModel } from "./provider-models.js";
import {
  createXaiEffortWrapper,
  createXaiPromptCacheAffinityWrapper,
  createXaiResponsesFallbackWrapper,
  createXaiToolCallArgumentDecodingWrapper,
  createXaiToolPayloadCompatibilityWrapper,
} from "./stream.js";
import { fetchXaiUsage } from "./usage.js";
import { fetchXaiAccountIdentity } from "./xai-account-identity.js";
import { refreshXaiOAuthCredential } from "./xai-oauth.js";
import { xaiWebOAuth } from "./xai-web-oauth.js";

/**
 * pi 0.82 widens Model<Api>["compat"] to a union of per-API compat shapes, so
 * the runtime model no longer satisfies applyXaiModelCompat's constraint
 * directly; intersect it with the helper's parameter type for the call.
 */
type XaiCompatModel = ProviderRuntimeModel & Parameters<typeof applyXaiModelCompat>[0];

const PROVIDER_ID = "xai";

export default defineSingleProviderPluginEntry({
  id: "xai",
  name: "xAI Plugin",
  description: "Bundled xAI plugin",
  provider: {
    label: "xAI",
    aliases: ["x-ai"],
    docsPath: "/providers/xai",
    auth: [
      {
        methodId: "api-key",
        label: "xAI API key",
        hint: "API key",
        optionKey: "xaiApiKey",
        flagName: "--xai-api-key",
        envVar: "XAI_API_KEY",
        promptMessage: "Enter xAI API key",
        defaultModel: xaiDefaultModelRef,
        applyConfig: (cfg) => applyXaiConfig(cfg),
        wizard: {
          groupLabel: "xAI (Grok)",
        },
      },
    ],
    catalog: {
      buildProvider: buildXaiProvider,
    },
    prepareExtraParams: (ctx) => {
      if (ctx.extraParams?.tool_stream !== undefined) {
        return ctx.extraParams;
      }
      return {
        ...ctx.extraParams,
        tool_stream: true,
      };
    },
    wrapStreamFn: (ctx) =>
      createXaiResponsesFallbackWrapper(
        createXaiPromptCacheAffinityWrapper(
          createXaiEffortWrapper(
            createToolStreamWrapper(
              createXaiToolCallArgumentDecodingWrapper(createXaiToolPayloadCompatibilityWrapper(ctx.streamFn)),
              ctx.extraParams?.tool_stream !== false,
            ),
            ctx.thinkingLevel,
          ),
        ),
      ),
    normalizeResolvedModel: ({ model }) => applyXaiModelCompat(model as XaiCompatModel),
    // A catalogue row the registry does not hold yet; any other id resolves to nothing.
    resolveDynamicModel: (ctx) => resolveXaiCatalogueModel({ providerId: PROVIDER_ID, ctx }),
    // Renew an expired xAI OAuth access token from its refresh token. The Player One
    // UI obtains the initial token via the onboard.oauth flow; core
    // auth-profile code calls this when the stored access token has expired.
    webOAuth: xaiWebOAuth,
    fetchAccountIdentity: fetchXaiAccountIdentity,
    refreshOAuth: refreshXaiOAuthCredential,
    // The sign-in's usage meter: its allowance, on-demand usage and prepaid
    // balance from the Grok CLI's billing read. An API key has none.
    usage: { authMode: "oauth-accounts", signInOnlyMeter: true },
    resolveUsageAuth: async (ctx) => await ctx.resolveOAuthToken(),
    fetchUsageSnapshot: async (ctx) => await fetchXaiUsage(ctx.token, ctx.timeoutMs, ctx.fetchFn),
  },
  // No register() hook: Player One intentionally does not expose xAI's metered
  // server-side tools (Grok web search, x_search, code_execution). Chat runs on
  // the user's X Premium / SuperGrok subscription with no per-call API charges.
  // Grok speech (speech-provider.ts) is a built-in speech provider of the core
  // (tts/provider-registry.ts), so it serves whatever the plugin allowlist says.
});
