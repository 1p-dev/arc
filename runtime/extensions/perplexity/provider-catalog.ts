import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

export const PERPLEXITY_PROVIDER_ID = "perplexity";
/** The Agent API, which speaks OpenAI's Responses format: POST /v1/responses. */
export const PERPLEXITY_BASE_URL = "https://api.perplexity.ai/v1";

/**
 * Perplexity's models are the curated catalogue's perplexity rows, read on every
 * call so a refreshed catalogue is what the next caller sees. There is no live
 * /models scan and no list in code.
 */
export function buildPerplexityProvider(): ModelProviderConfig {
  return {
    baseUrl: PERPLEXITY_BASE_URL,
    api: "openai-responses",
    models: curatedModelDefinitionsForProvider(PERPLEXITY_PROVIDER_ID),
  };
}
