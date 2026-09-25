import {
  applyAgentDefaultModelPrimary,
  applyProviderConfigWithDefaultModels,
  withAgentModelAliases,
  type EasyConfig,
} from "easy/plugin-sdk/provider-onboard";
import { XAI_BASE_URL, type XaiApi, xaiCatalogueApi, xaiDefaultModelRef } from "./model-definitions.js";

// The connection only, never a copy of a catalogue row: an inline config row
// wins resolution over the catalogue and would freeze its price and window
// against every refresh (the boot routing check drops such copies).
function applyXaiConnection(cfg: EasyConfig, api: XaiApi): EasyConfig {
  const modelRef = xaiDefaultModelRef();
  return applyProviderConfigWithDefaultModels(cfg, {
    agentModels: modelRef
      ? withAgentModelAliases(cfg.agents?.defaults?.models, [{ modelRef, alias: "Grok" }])
      : { ...cfg.agents?.defaults?.models },
    providerId: "xai",
    api,
    baseUrl: XAI_BASE_URL,
    defaultModels: [],
  });
}

export function applyXaiProviderConfig(cfg: EasyConfig): EasyConfig {
  return applyXaiConnection(cfg, "openai-completions");
}

export function applyXaiResponsesApiConfig(cfg: EasyConfig): EasyConfig {
  return applyXaiConnection(cfg, "openai-responses");
}

/** The connection on the catalogue's API, plus the catalogue's recommended xAI model as the agent default. */
export function applyXaiConfig(cfg: EasyConfig): EasyConfig {
  const next = applyXaiConnection(cfg, xaiCatalogueApi());
  const modelRef = xaiDefaultModelRef();
  return modelRef ? applyAgentDefaultModelPrimary(next, modelRef) : next;
}
