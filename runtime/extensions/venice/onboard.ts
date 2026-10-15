import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyProviderConfigWithModelCatalogPreset,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { VENICE_BASE_URL, VENICE_PROVIDER_ID } from "./provider-catalog.js";

/** `venice/<id>` of Venice's recommended catalogue row, read when onboarding runs; undefined seeds no model. */
export function veniceDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(VENICE_PROVIDER_ID);
}

// The connection, and the recommended model in the allowlist. Venice's models
// come from the curated catalogue through the per-run registry, so onboarding
// writes no model rows into the config: a config row would win resolution over
// the catalogue and keep its price and window after the catalogue moves on.
// Rows an older onboarding wrote are kept as they are.
function applyVenicePreset(cfg: PlayerOneConfig, primaryModelRef?: string): PlayerOneConfig {
  const defaultModelRef = veniceDefaultModelRef();
  return applyProviderConfigWithModelCatalogPreset(cfg, {
    providerId: VENICE_PROVIDER_ID,
    api: "openai-completions",
    baseUrl: VENICE_BASE_URL,
    catalogModels: [],
    // The recommended model joins the model allowlist, with no label.
    aliases: defaultModelRef ? [defaultModelRef] : [],
    primaryModelRef,
  });
}

export function applyVeniceProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyVenicePreset(cfg);
}

export function applyVeniceConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyVenicePreset(cfg, veniceDefaultModelRef());
}
