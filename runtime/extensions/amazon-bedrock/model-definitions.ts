import {
  curatedDefaultModelRef,
  curatedModelDefinitionsForProvider,
  type ModelDefinitionConfig,
} from "player-one/plugin-sdk/provider-models";

const PROVIDER_ID = "amazon-bedrock";

// The model catalogue (runtime/src/catalog/models/amazon-bedrock.jsonc) is
// Amazon Bedrock's only model source. Everything here reads it when called,
// never at import, so a catalogue refreshed while the gateway runs reaches the
// next call.

/** Amazon Bedrock's dispatchable catalogue rows, as provider model definitions. */
export function buildAmazonBedrockCatalogModels(): ModelDefinitionConfig[] {
  return curatedModelDefinitionsForProvider(PROVIDER_ID);
}

/** `amazon-bedrock/<recommended id>`, the ref onboarding seeds, or undefined when the catalogue has no Bedrock row. */
export function amazonBedrockDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(PROVIDER_ID);
}
