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
  description: "Bundled xAI API plugin",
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
  },
  // SuperGrok / X Premium subscription OAuth, identity, refresh, and usage live
  // in the portable `xai-subscription` attachment extension.
  // Grok speech (speech-provider.ts) is a built-in speech provider of the core
  // (tts/provider-registry.ts), so it serves whatever the plugin allowlist says.
});
