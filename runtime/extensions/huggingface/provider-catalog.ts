import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

export const HUGGINGFACE_PROVIDER_ID = "huggingface";
/** Hugging Face Inference Providers' OpenAI-compatible router. */
export const HUGGINGFACE_BASE_URL = "https://router.huggingface.co/v1";

/**
 * Hugging Face's models are the curated catalogue's huggingface rows, read on
 * every call so a refreshed catalogue is what the next caller sees. Each row
 * pins one serving provider with its `<model>:<provider>` id. There is no live
 * /models scan and no list in code.
 */
export function buildHuggingfaceProvider(): ModelProviderConfig {
  return {
    baseUrl: HUGGINGFACE_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(HUGGINGFACE_PROVIDER_ID),
  };
}
