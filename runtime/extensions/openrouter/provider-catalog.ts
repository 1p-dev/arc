import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

export const OPENROUTER_PROVIDER_ID = "openrouter";
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * OpenRouter's models are the curated catalogue's openrouter rows, read on
 * every call so a refreshed catalogue is what the next caller sees. There is no
 * live /models scan and no list in code; the operator adds a model through the
 * catalogue.
 */
export function buildOpenrouterProvider(): ModelProviderConfig {
  return {
    baseUrl: OPENROUTER_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(OPENROUTER_PROVIDER_ID),
  };
}
