import { bedrockRuntimeBaseUrl } from "player-one/plugin-sdk/provider-models";
import {
  applyAgentDefaultModelPrimary,
  applyProviderConfigWithDefaultModels,
  withAgentModelAliases,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { amazonBedrockDefaultModelRef } from "./model-definitions.js";

/** The region a Bedrock API key entered at onboarding is used in; the connect card offers the others. */
const ONBOARDING_REGION = "us-east-1";

// Onboarding writes the connection only, never a copy of a catalogue row: an
// inline config row wins resolution over the catalogue and would freeze its
// price and window against every refresh (the boot routing check drops such
// copies). The models come from the catalogue through the implicit Bedrock
// provider (agents/models-config.providers.ts).
export function applyAmazonBedrockProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const modelRef = amazonBedrockDefaultModelRef();
  return applyProviderConfigWithDefaultModels(cfg, {
    agentModels: modelRef
      ? withAgentModelAliases(cfg.agents?.defaults?.models, [{ modelRef, alias: "Amazon Bedrock" }])
      : { ...cfg.agents?.defaults?.models },
    providerId: "amazon-bedrock",
    api: "bedrock-converse-stream",
    baseUrl: bedrockRuntimeBaseUrl(ONBOARDING_REGION),
    defaultModels: [],
  });
}

/** The connection, plus the catalogue's recommended Bedrock model as the agent default. */
export function applyAmazonBedrockConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const next = applyAmazonBedrockProviderConfig(cfg);
  const modelRef = amazonBedrockDefaultModelRef();
  return modelRef ? applyAgentDefaultModelPrimary(next, modelRef) : next;
}
