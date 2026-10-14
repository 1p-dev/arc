import {
  applyAgentDefaultModelPrimary,
  applyProviderConfigWithDefaultModels,
  withAgentModelAliases,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { XAI_BASE_URL, type XaiApi, xaiDefaultModelRef } from "./model-definitions.js";

// The connection only, never a copy of a catalogue row: an inline config row
// wins resolution over the catalogue and would freeze its price and window
// against every refresh (the boot routing check drops such copies). Without an
// `api` it names none (or keeps the one it had), so dispatch reads the
// catalogue's and a later change of default reaches it with no migration.
function applyXaiConnection(cfg: PlayerOneConfig, api?: XaiApi): PlayerOneConfig {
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

export function applyXaiProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyXaiConnection(cfg, "openai-completions");
}

export function applyXaiResponsesApiConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyXaiConnection(cfg, "openai-responses");
}

/**
 * The connection, on the catalogue's API without writing it down (#867), plus
 * the catalogue's recommended xAI model as the agent default.
 */
export function applyXaiConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const next = applyXaiConnection(cfg);
  const modelRef = xaiDefaultModelRef();
  return modelRef ? applyAgentDefaultModelPrimary(next, modelRef) : next;
}
