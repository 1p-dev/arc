import {
  curatedDefaultModelRef,
  curatedModelDefinitionsForProvider,
  type ModelDefinitionConfig,
} from "player-one/plugin-sdk/provider-models";

export const MISTRAL_BASE_URL = "https://api.mistral.ai/v1";

const PROVIDER_ID = "mistral";

// The model catalogue (runtime/src/catalog/models/mistral.jsonc) is Mistral's
// only model source. Everything here reads it when called, never at import, so
// a catalogue refreshed while the gateway runs reaches the next call.

/** Mistral's dispatchable catalogue rows, as provider model definitions. */
export function buildMistralCatalogModels(): ModelDefinitionConfig[] {
  return curatedModelDefinitionsForProvider(PROVIDER_ID);
}

/** `mistral/<recommended id>`, the ref onboarding seeds, or undefined when the catalogue has no Mistral row. */
export function mistralDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(PROVIDER_ID);
}
