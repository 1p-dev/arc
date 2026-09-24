import { uncuratedFamilyEffortDefault } from "easy/plugin-sdk/curated-models";
import { definePluginEntry } from "easy/plugin-sdk/plugin-entry";
import {
  createAnthropicToolsCacheWrapper,
  createBedrockNoCacheWrapper,
  isAnthropicBedrockModel,
} from "easy/plugin-sdk/provider-stream";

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
      // Bedrock stays on live discovery: its region-prefixed ids are ones no
      // catalogue row names, so a model's default comes from its family, and
      // the one owner of the family rules is the catalogue module.
      resolveDefaultThinkingLevel: ({ modelId }) => uncuratedFamilyEffortDefault(PROVIDER_ID, modelId),
    });
  },
});
