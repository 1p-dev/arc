import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

export const NVIDIA_PROVIDER_ID = "nvidia";
export const NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";

// The catalogue's nvidia rows (catalog/models/nvidia.jsonc), read when the
// provider is built, never at import, so a refreshed catalogue reaches the
// next build.
export function buildNvidiaProvider(): ModelProviderConfig {
  return {
    baseUrl: NVIDIA_BASE_URL,
    api: "openai-completions",
    models: curatedModelDefinitionsForProvider(NVIDIA_PROVIDER_ID),
  };
}
