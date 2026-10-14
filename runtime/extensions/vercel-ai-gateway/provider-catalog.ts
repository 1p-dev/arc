import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

export const VERCEL_AI_GATEWAY_PROVIDER_ID = "vercel-ai-gateway";
/** The gateway's Anthropic Messages API root, where the Claude rows dispatch. */
export const VERCEL_AI_GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh";

/**
 * Vercel AI Gateway's models are the curated catalogue's vercel-ai-gateway
 * rows, read on every call so a refreshed catalogue is what the next caller
 * sees. There is no live /models scan and no list in code.
 *
 * Each row names its own wire API. The Claude rows speak the Anthropic
 * Messages API at this base URL, and the others speak Chat Completions under
 * /v1, where the generic curated registration places them (the
 * KNOWN_PROVIDERS entry's `baseUrlByApi`).
 */
export function buildVercelAiGatewayProvider(): ModelProviderConfig {
  return {
    baseUrl: VERCEL_AI_GATEWAY_BASE_URL,
    api: "anthropic-messages",
    models: curatedModelDefinitionsForProvider(VERCEL_AI_GATEWAY_PROVIDER_ID),
  };
}
