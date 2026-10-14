import { curatedDefaultModelRef, DEEPSEEK_BASE_URL } from "player-one/plugin-sdk/provider-models";
import {
  applyAgentDefaultModelPrimary,
  applyProviderConfigWithDefaultModels,
  withAgentModelAliases,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { DEEPSEEK_PROVIDER_ID } from "./provider-catalog.js";

/** `deepseek/<id>` of DeepSeek's recommended catalogue row, read when onboarding runs; undefined seeds no model. */
export function deepSeekDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(DEEPSEEK_PROVIDER_ID);
}

// The connection only, never a copy of a catalogue row: an inline config row
// wins resolution over the catalogue and would freeze its price and window
// against every refresh (the boot routing check drops such copies).
export function applyDeepSeekProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const modelRef = deepSeekDefaultModelRef();
  return applyProviderConfigWithDefaultModels(cfg, {
    agentModels: modelRef
      ? withAgentModelAliases(cfg.agents?.defaults?.models, [{ modelRef, alias: "DeepSeek" }])
      : { ...cfg.agents?.defaults?.models },
    providerId: DEEPSEEK_PROVIDER_ID,
    api: "openai-completions",
    baseUrl: DEEPSEEK_BASE_URL,
    defaultModels: [],
  });
}

/** The connection, plus the catalogue's recommended DeepSeek model as the agent default. */
export function applyDeepSeekConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const next = applyDeepSeekProviderConfig(cfg);
  const modelRef = deepSeekDefaultModelRef();
  return modelRef ? applyAgentDefaultModelPrimary(next, modelRef) : next;
}
