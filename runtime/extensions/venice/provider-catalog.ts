import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

export const VENICE_PROVIDER_ID = "venice";
export const VENICE_BASE_URL = "https://api.venice.ai/api/v1";

/**
 * Venice's models are the curated catalogue's venice rows, read on every call
 * so a refreshed catalogue is what the next caller sees. There is no live
 * /models scan and no list in code.
 */
export function buildVeniceProvider(): ModelProviderConfig {
  return {
    baseUrl: VENICE_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(VENICE_PROVIDER_ID),
  };
}
