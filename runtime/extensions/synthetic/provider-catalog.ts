import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

export const SYNTHETIC_PROVIDER_ID = "synthetic";
/** Synthetic's OpenAI-compatible API (https://dev.synthetic.new/docs/openai/chat-completions). */
export const SYNTHETIC_BASE_URL = "https://api.synthetic.new/openai/v1";

/**
 * Synthetic's models are the curated catalogue's synthetic rows, read on every
 * call so a refreshed catalogue is what the next caller sees. There is no list
 * in code.
 */
export function buildSyntheticProvider(): ModelProviderConfig {
  return {
    baseUrl: SYNTHETIC_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(SYNTHETIC_PROVIDER_ID),
  };
}
