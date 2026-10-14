import {
  applyAgentDefaultModelPrimary,
  applyProviderConfigWithDefaultModels,
  withAgentModelAliases,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { resolveZaiBaseUrl, zaiDefaultModelRef } from "./model-definitions.js";

type ZaiOnboardParams = { endpoint?: string; modelId?: string };

function resolveZaiPresetBaseUrl(cfg: PlayerOneConfig, endpoint?: string): string {
  const existingProvider = cfg.models?.providers?.zai;
  const existingBaseUrl = typeof existingProvider?.baseUrl === "string" ? existingProvider.baseUrl.trim() : "";
  return endpoint ? resolveZaiBaseUrl(endpoint) : existingBaseUrl || resolveZaiBaseUrl();
}

/** The model onboarding picks: the one endpoint detection verified, else the catalogue's recommended row. */
function zaiOnboardModelRef(params?: ZaiOnboardParams): string | undefined {
  const modelId = params?.modelId?.trim();
  return modelId ? `zai/${modelId}` : zaiDefaultModelRef();
}

// The connection only, never a copy of a catalogue row: an inline config row
// wins resolution over the catalogue and would freeze its price and window
// against every refresh (the boot routing check drops such copies).
export function applyZaiProviderConfig(cfg: PlayerOneConfig, params?: ZaiOnboardParams): PlayerOneConfig {
  const modelRef = zaiOnboardModelRef(params);
  return applyProviderConfigWithDefaultModels(cfg, {
    agentModels: modelRef
      ? withAgentModelAliases(cfg.agents?.defaults?.models, [{ modelRef, alias: "GLM" }])
      : { ...cfg.agents?.defaults?.models },
    providerId: "zai",
    api: "openai-completions",
    baseUrl: resolveZaiPresetBaseUrl(cfg, params?.endpoint),
    defaultModels: [],
  });
}

/** The connection, plus the chosen Z.AI model as the agent default. */
export function applyZaiConfig(cfg: PlayerOneConfig, params?: ZaiOnboardParams): PlayerOneConfig {
  const next = applyZaiProviderConfig(cfg, params);
  const modelRef = zaiOnboardModelRef(params);
  return modelRef ? applyAgentDefaultModelPrimary(next, modelRef) : next;
}
