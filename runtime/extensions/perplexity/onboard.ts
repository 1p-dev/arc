import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyProviderConfigWithModelCatalogPreset,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { PERPLEXITY_BASE_URL, PERPLEXITY_PROVIDER_ID } from "./provider-catalog.js";

/** `perplexity/<id>` of Perplexity's recommended catalogue row, read when onboarding runs; undefined seeds no model. */
export function perplexityDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(PERPLEXITY_PROVIDER_ID);
}

// The connection, and the recommended model in the allowlist. Perplexity's models
// come from the curated catalogue through the per-run registry, so onboarding
// writes no model rows into the config: a config row would win resolution over
// the catalogue and keep its price and window after the catalogue moves on.
// Rows an older onboarding wrote are kept as they are.
function applyPerplexityPreset(cfg: PlayerOneConfig, primaryModelRef?: string): PlayerOneConfig {
  const defaultModelRef = perplexityDefaultModelRef();
  return applyProviderConfigWithModelCatalogPreset(cfg, {
    providerId: PERPLEXITY_PROVIDER_ID,
    api: "openai-responses",
    baseUrl: PERPLEXITY_BASE_URL,
    catalogModels: [],
    // The recommended model joins the model allowlist, with no label.
    aliases: defaultModelRef ? [defaultModelRef] : [],
    primaryModelRef,
  });
}

export function applyPerplexityProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyPerplexityPreset(cfg);
}

export function applyPerplexityConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyPerplexityPreset(cfg, perplexityDefaultModelRef());
}
