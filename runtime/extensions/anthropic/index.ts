import { recommendedModelForProvider } from "player-one/plugin-sdk/curated-models";
import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "player-one/plugin-sdk/provider-auth";
import { anthropicMediaUnderstandingProvider } from "./media-understanding-provider.js";
import { wrapAnthropicPublicStreamFn } from "./stream.js";

const PROVIDER_ID = "anthropic";

/** The provider's recommended row as a `provider/id` ref, read when asked: the catalogue can change while the gateway runs. */
function anthropicDefaultModelRef(): string | undefined {
  const id = recommendedModelForProvider("anthropic");
  return id ? `${PROVIDER_ID}/${id}` : undefined;
}

export default definePluginEntry({
  id: PROVIDER_ID,
  name: "Anthropic Provider",
  description: "Bundled Anthropic API provider plugin",
  register(api) {
    api.registerProvider({
      id: PROVIDER_ID,
      label: "Anthropic",
      familyHarnesses: ["claude"],
      docsPath: "/providers/models",
      envVars: ["ANTHROPIC_API_KEY"],
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: PROVIDER_ID,
          methodId: "api-key",
          label: "Anthropic API key",
          hint: "Direct Anthropic API key",
          optionKey: "anthropicApiKey",
          flagName: "--anthropic-api-key",
          envVar: "ANTHROPIC_API_KEY",
          promptMessage: "Enter Anthropic API key",
          defaultModel: anthropicDefaultModelRef,
          expectedProviders: ["anthropic"],
          wizard: {
            choiceId: "apiKey",
            choiceLabel: "Anthropic API key",
            groupId: "anthropic",
            groupLabel: "Anthropic",
            groupHint: "setup-token + API key",
          },
        }),
      ],
      capabilities: {
        providerFamily: "anthropic",
        dropThinkingBlockModelHints: ["claude"],
        anthropicNativeCacheControl: true,
        anthropicRunToolPlan: true,
        promptCachePolicy: "anthropic-native",
        transientPlanProfile: true,
      },
      // Public Anthropic API-key wrappers (tools cache, beta headers, system-role messages).
      // Subscription OAuth shaping is layered on by the `anthropic-subscription` attachment.
      wrapStreamFn: (ctx) =>
        wrapAnthropicPublicStreamFn({
          streamFn: ctx.streamFn,
          provider: ctx.provider,
          modelId: ctx.modelId,
          extraParams: ctx.extraParams,
          onWarn: (message) => api.logger.warn(message),
          onDebug: (message) => api.logger.debug?.(message),
        }),
    });
    api.registerMediaUnderstandingProvider(anthropicMediaUnderstandingProvider);
  },
});
