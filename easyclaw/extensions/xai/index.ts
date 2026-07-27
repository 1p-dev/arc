import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/core";
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { applyXaiModelCompat } from "openclaw/plugin-sdk/provider-models";
import { createToolStreamWrapper } from "openclaw/plugin-sdk/provider-stream";
import { applyXaiConfig, XAI_DEFAULT_MODEL_REF } from "./onboard.js";
import { buildXaiProvider } from "./provider-catalog.js";
import { isModernXaiModel, resolveXaiForwardCompatModel } from "./provider-models.js";
import {
  createXaiToolCallArgumentDecodingWrapper,
  createXaiToolPayloadCompatibilityWrapper,
} from "./stream.js";
import { refreshXaiOAuthCredential } from "./xai-oauth.js";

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
        defaultModel: XAI_DEFAULT_MODEL_REF,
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
      createToolStreamWrapper(
        createXaiToolCallArgumentDecodingWrapper(
          createXaiToolPayloadCompatibilityWrapper(ctx.streamFn),
        ),
        ctx.extraParams?.tool_stream !== false,
      ),
    normalizeResolvedModel: ({ model }) => applyXaiModelCompat(model as XaiCompatModel),
    resolveDynamicModel: (ctx) => resolveXaiForwardCompatModel({ providerId: PROVIDER_ID, ctx }),
    // Renew an expired xAI OAuth access token from its refresh token. The Easy
    // UI obtains the initial token via the plugin's onboard.oauth flow; core
    // auth-profile code calls this when the stored access token has expired.
    refreshOAuth: refreshXaiOAuthCredential,
    isModernModelRef: ({ modelId }) => isModernXaiModel(modelId),
  },
  // No register() hook: Easy intentionally does not expose xAI's metered
  // server-side tools (Grok web search, x_search, code_execution). Chat runs on
  // the user's X Premium / SuperGrok subscription with no per-call API charges.
});
