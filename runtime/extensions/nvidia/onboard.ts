import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyAgentDefaultModelPrimary,
  applyProviderConfigWithDefaultModels,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { NVIDIA_BASE_URL, NVIDIA_PROVIDER_ID } from "./provider-catalog.js";

/** `nvidia/<id>` of NVIDIA's recommended catalogue row, read when onboarding runs; undefined seeds no model. */
export function nvidiaDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(NVIDIA_PROVIDER_ID);
}

// The connection only, never a copy of a catalogue row: an inline config row
// wins resolution over the catalogue and would freeze it against every refresh
// (the boot routing check drops such copies).
export function applyNvidiaProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyProviderConfigWithDefaultModels(cfg, {
    agentModels: { ...cfg.agents?.defaults?.models },
    providerId: NVIDIA_PROVIDER_ID,
    api: "openai-completions",
    baseUrl: NVIDIA_BASE_URL,
    defaultModels: [],
  });
}

/** The connection, plus the catalogue's recommended NVIDIA model as the agent default. */
export function applyNvidiaConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const next = applyNvidiaProviderConfig(cfg);
  const modelRef = nvidiaDefaultModelRef();
  return modelRef ? applyAgentDefaultModelPrimary(next, modelRef) : next;
}
