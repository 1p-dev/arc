import { curatedEffortSpec, curatedHostedAnthropicEffortDefault } from "player-one/plugin-sdk/curated-models";
import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "player-one/plugin-sdk/provider-auth";
import {
  createAnthropicToolsCacheWrapper,
  createBedrockNoCacheWrapper,
  createBedrockRequestShapeWrapper,
  isAnthropicBedrockModel,
} from "player-one/plugin-sdk/provider-stream";
import { amazonBedrockConnectionProblem } from "./connection-check.js";
import { amazonBedrockDefaultModelRef } from "./model-definitions.js";
import { applyAmazonBedrockConfig } from "./onboard.js";

const PROVIDER_ID = "amazon-bedrock";
const API_KEY_ENV_VAR = "AWS_BEARER_TOKEN_BEDROCK";

export default definePluginEntry({
  id: PROVIDER_ID,
  name: "Amazon Bedrock Provider",
  description: "Bundled Amazon Bedrock provider plugin",
  register(api) {
    api.registerProvider({
      id: PROVIDER_ID,
      label: "Amazon Bedrock",
      docsPath: "/providers/models",
      envVars: [API_KEY_ENV_VAR],
      // A long-term Bedrock API key, kept in the vault and sent as a bearer
      // token in the region it was created in. The host's own AWS credentials
      // (a key pair, a profile, a role) need no auth method: they are found at
      // dispatch (agents/aws-credentials.ts).
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: PROVIDER_ID,
          methodId: "api-key",
          label: "Amazon Bedrock API key",
          hint: "Long-term Bedrock API key",
          optionKey: "amazonBedrockApiKey",
          flagName: "--amazon-bedrock-api-key",
          envVar: API_KEY_ENV_VAR,
          promptMessage: "Enter a long-term Amazon Bedrock API key created in us-east-1",
          defaultModel: amazonBedrockDefaultModelRef,
          applyConfig: (cfg) => applyAmazonBedrockConfig(cfg),
          expectedProviders: [PROVIDER_ID],
          wizard: {
            choiceId: "amazon-bedrock-api-key",
            choiceLabel: "Amazon Bedrock API key",
            groupId: PROVIDER_ID,
            groupLabel: "Amazon Bedrock",
            groupHint: "API key",
            methodId: "api-key",
          },
        }),
      ],
      // A catalogue row's request is shaped from the row (bedrock-request-shape.ts)
      // and nothing else touches it; an id the catalogue does not carry keeps
      // the uncurated cache handling. Every request is pinned to its endpoint's
      // region either way.
      wrapStreamFn: ({ modelId, streamFn, thinkingLevel }) => {
        if (curatedEffortSpec(PROVIDER_ID, modelId)) {
          return createBedrockRequestShapeWrapper(streamFn, thinkingLevel);
        }
        const cached = isAnthropicBedrockModel(modelId)
          ? createAnthropicToolsCacheWrapper(streamFn)
          : createBedrockNoCacheWrapper(streamFn);
        return createBedrockRequestShapeWrapper(cached, thinkingLevel);
      },
      // A catalogue row's own default; an id the catalogue does not carry
      // (`us.anthropic.<model>-v1:0`) takes the anthropic row that id names.
      resolveDefaultThinkingLevel: ({ modelId }) =>
        curatedEffortSpec(PROVIDER_ID, modelId)?.default ?? curatedHostedAnthropicEffortDefault(modelId),
      ...({
        validateConnectionWrite: (write: Parameters<typeof amazonBedrockConnectionProblem>[0]) =>
          amazonBedrockConnectionProblem(write),
      } as Record<string, unknown>),
    });
  },
});
