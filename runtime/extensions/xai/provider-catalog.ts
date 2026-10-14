import type { ModelProviderConfig } from "player-one/plugin-sdk/provider-models";
import { buildXaiCatalogModels, XAI_BASE_URL, xaiCatalogueApi } from "./model-definitions.js";

export function buildXaiProvider(api: ModelProviderConfig["api"] = xaiCatalogueApi()): ModelProviderConfig {
  return {
    baseUrl: XAI_BASE_URL,
    api,
    models: buildXaiCatalogModels(),
  };
}
