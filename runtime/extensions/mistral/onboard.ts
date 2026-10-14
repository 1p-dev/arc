import {
  applyAgentDefaultModelPrimary,
  applyProviderConfigWithDefaultModels,
  withAgentModelAliases,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { MISTRAL_BASE_URL, mistralDefaultModelRef } from "./model-definitions.js";

// Onboarding writes the connection only, never a copy of a catalogue row: an
// inline config row wins resolution over the catalogue and would freeze its
// price and window against every refresh (the boot routing check drops such
// copies). The models come from the catalogue through the curated registry.
export function applyMistralProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const modelRef = mistralDefaultModelRef();
  return applyProviderConfigWithDefaultModels(cfg, {
    agentModels: modelRef
      ? withAgentModelAliases(cfg.agents?.defaults?.models, [{ modelRef, alias: "Mistral" }])
      : { ...cfg.agents?.defaults?.models },
    providerId: "mistral",
    api: "openai-completions",
    baseUrl: MISTRAL_BASE_URL,
    defaultModels: [],
  });
}

/** The connection, plus the catalogue's recommended Mistral model as the agent default. */
export function applyMistralConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const next = applyMistralProviderConfig(cfg);
  const modelRef = mistralDefaultModelRef();
  return modelRef ? applyAgentDefaultModelPrimary(next, modelRef) : next;
}
