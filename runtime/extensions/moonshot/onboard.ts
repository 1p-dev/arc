import {
  applyAgentDefaultModelPrimary,
  applyProviderConfigWithDefaultModels,
  withAgentModelAliases,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { MOONSHOT_BASE_URL, moonshotDefaultModelRef } from "./provider-catalog.js";

export const MOONSHOT_CN_BASE_URL = "https://api.moonshot.cn/v1";

// The connection only, never a copy of a catalogue row: an inline config row
// wins resolution over the catalogue and would freeze its price and window
// against every refresh (the boot routing check drops such copies).
function applyMoonshotConnection(cfg: PlayerOneConfig, baseUrl: string): PlayerOneConfig {
  const modelRef = moonshotDefaultModelRef();
  return applyProviderConfigWithDefaultModels(cfg, {
    agentModels: modelRef
      ? withAgentModelAliases(cfg.agents?.defaults?.models, [{ modelRef, alias: "Kimi" }])
      : { ...cfg.agents?.defaults?.models },
    providerId: "moonshot",
    api: "openai-completions",
    baseUrl,
    defaultModels: [],
  });
}

function withRecommendedPrimary(cfg: PlayerOneConfig): PlayerOneConfig {
  const modelRef = moonshotDefaultModelRef();
  return modelRef ? applyAgentDefaultModelPrimary(cfg, modelRef) : cfg;
}

export function applyMoonshotProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyMoonshotConnection(cfg, MOONSHOT_BASE_URL);
}

export function applyMoonshotProviderConfigCn(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyMoonshotConnection(cfg, MOONSHOT_CN_BASE_URL);
}

/** The connection, plus the catalogue's recommended Moonshot model as the agent default. */
export function applyMoonshotConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return withRecommendedPrimary(applyMoonshotProviderConfig(cfg));
}

/** The China connection, plus the catalogue's recommended Moonshot model as the agent default. */
export function applyMoonshotConfigCn(cfg: PlayerOneConfig): PlayerOneConfig {
  return withRecommendedPrimary(applyMoonshotProviderConfigCn(cfg));
}
