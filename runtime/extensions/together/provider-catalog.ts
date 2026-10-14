import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

export const TOGETHER_PROVIDER_ID = "together";
export const TOGETHER_BASE_URL = "https://api.together.xyz/v1";

/**
 * Together's models are the curated catalogue's together rows, read on every
 * call so a refreshed catalogue is what the next caller sees. There is no list
 * in code.
 */
export function buildTogetherProvider(): ModelProviderConfig {
  return {
    baseUrl: TOGETHER_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(TOGETHER_PROVIDER_ID),
  };
}
