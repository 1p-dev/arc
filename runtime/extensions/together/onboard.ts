import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyProviderConfigWithModelCatalogPreset,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { TOGETHER_BASE_URL, TOGETHER_PROVIDER_ID } from "./provider-catalog.js";

/** `together/<id>` of Together's recommended catalogue row, read when onboarding runs; undefined seeds no model. */
export function togetherDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(TOGETHER_PROVIDER_ID);
}

// The connection, and the recommended model in the allowlist. Together's
// models come from the curated catalogue through the per-run registry, so
// onboarding writes no model rows into the config: a config row would win
// resolution over the catalogue and keep its price and window after the
// catalogue moves on. Rows an older onboarding wrote are kept as they are.
function applyTogetherPreset(cfg: PlayerOneConfig, primaryModelRef?: string): PlayerOneConfig {
  const defaultModelRef = togetherDefaultModelRef();
  return applyProviderConfigWithModelCatalogPreset(cfg, {
    providerId: TOGETHER_PROVIDER_ID,
    api: "openai-completions",
    baseUrl: TOGETHER_BASE_URL,
    catalogModels: [],
    // The recommended model joins the model allowlist, with no label.
    aliases: defaultModelRef ? [defaultModelRef] : [],
    primaryModelRef,
  });
}

export function applyTogetherProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyTogetherPreset(cfg);
}

export function applyTogetherConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyTogetherPreset(cfg, togetherDefaultModelRef());
}
