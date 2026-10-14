import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyAgentDefaultModelPrimary,
  withAgentModelAliases,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { OPENROUTER_PROVIDER_ID } from "./provider-catalog.js";

/** `openrouter/<id>` of OpenRouter's recommended catalogue row, read when onboarding runs; undefined seeds no model. */
export function openrouterDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(OPENROUTER_PROVIDER_ID);
}

/**
 * Adds OpenRouter's recommended model to the model allowlist, keeping any
 * alias the operator gave it. The catalogue is OpenRouter's model source, so
 * no model rows are written.
 */
export function applyOpenrouterProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const modelRef = openrouterDefaultModelRef();
  if (!modelRef) {
    return cfg;
  }
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        models: withAgentModelAliases(cfg.agents?.defaults?.models, [modelRef]),
      },
    },
  };
}

/** The allowlist entry, with OpenRouter's recommended model as the default. */
export function applyOpenrouterConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const modelRef = openrouterDefaultModelRef();
  const next = applyOpenrouterProviderConfig(cfg);
  return modelRef ? applyAgentDefaultModelPrimary(next, modelRef) : next;
}
