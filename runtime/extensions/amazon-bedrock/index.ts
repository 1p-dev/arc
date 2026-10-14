import { curatedHostedAnthropicEffortDefault } from "player-one/plugin-sdk/curated-models";
import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import {
  createAnthropicToolsCacheWrapper,
  createBedrockNoCacheWrapper,
  isAnthropicBedrockModel,
} from "player-one/plugin-sdk/provider-stream";

const PROVIDER_ID = "amazon-bedrock";

export default definePluginEntry({
  id: PROVIDER_ID,
  name: "Amazon Bedrock Provider",
  description: "Bundled Amazon Bedrock provider policy plugin",
  register(api) {
    api.registerProvider({
      id: PROVIDER_ID,
      label: "Amazon Bedrock",
      docsPath: "/providers/models",
      auth: [],
      wrapStreamFn: ({ modelId, streamFn }) =>
        isAnthropicBedrockModel(modelId)
          ? createAnthropicToolsCacheWrapper(streamFn)
          : createBedrockNoCacheWrapper(streamFn),
      // Bedrock stays on live discovery and names Anthropic's models its own
      // way (`us.anthropic.<model>-v1:0`), so a model's default comes from the
      // anthropic catalogue row that id names.
      resolveDefaultThinkingLevel: ({ modelId }) => curatedHostedAnthropicEffortDefault(modelId),
    });
  },
});
