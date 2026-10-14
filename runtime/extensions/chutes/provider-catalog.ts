import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

export const CHUTES_PROVIDER_ID = "chutes";
export const CHUTES_BASE_URL = "https://llm.chutes.ai/v1";

/**
 * Chutes' models are the curated catalogue's chutes rows, read on every call
 * so a refreshed catalogue is what the next caller sees. There is no live
 * /models scan and no list in code.
 */
export function buildChutesProvider(): ModelProviderConfig {
  return {
    baseUrl: CHUTES_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(CHUTES_PROVIDER_ID),
  };
}
