import {
  curatedModelDefinitionsForProvider,
  DEEPSEEK_BASE_URL,
  type ModelProviderConfig,
} from "player-one/plugin-sdk/provider-models";

export const DEEPSEEK_PROVIDER_ID = "deepseek";

// The catalogue's deepseek rows, read when the provider is built, never at
// import, so a refreshed catalogue reaches the next build.
export function buildDeepSeekProvider(): ModelProviderConfig {
  return {
    baseUrl: DEEPSEEK_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(DEEPSEEK_PROVIDER_ID),
  };
}
