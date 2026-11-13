import type { ModelsJsonProviderConfig } from "player-one/plugin-sdk/provider-models";
import {
  curatedModelDefinitionsForProvider,
  resolveAnthropicVertexRegion,
} from "player-one/plugin-sdk/provider-models";

const PROVIDER_ID = "anthropic-vertex";
const GCP_VERTEX_CREDENTIALS_MARKER = "gcp-vertex-credentials";

// The models are the catalogue's anthropic-vertex rows
// (catalog/models/anthropic-vertex.jsonc), read when the provider is built,
// never at import, so a refreshed catalogue reaches the next build.
export function buildAnthropicVertexProvider(params?: { env?: NodeJS.ProcessEnv }): ModelsJsonProviderConfig {
  const region = resolveAnthropicVertexRegion(params?.env);
  const baseUrl =
    region.toLowerCase() === "global"
      ? "https://aiplatform.googleapis.com"
      : `https://${region}-aiplatform.googleapis.com`;

  return {
    baseUrl,
    api: "anthropic-messages",
    apiKey: GCP_VERTEX_CREDENTIALS_MARKER,
    models: curatedModelDefinitionsForProvider(PROVIDER_ID),
  };
}
