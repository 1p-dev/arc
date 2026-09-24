import { curatedDefaultModelRef } from "easy/plugin-sdk/provider-models";
import { applyProviderConfigWithModelCatalogPreset, type EasyConfig } from "easy/plugin-sdk/provider-onboard";
import { SYNTHETIC_BASE_URL, SYNTHETIC_PROVIDER_ID } from "./provider-catalog.js";

/** `synthetic/<id>` of Synthetic's recommended catalogue row, read when onboarding runs; undefined seeds no model. */
export function syntheticDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(SYNTHETIC_PROVIDER_ID);
}

// The connection, and the recommended model in the allowlist. Synthetic's
// models come from the curated catalogue through the per-run registry, so
// onboarding writes no model rows into the config: a config row would win
// resolution over the catalogue and keep its price and window after the
// catalogue moves on. Rows an older onboarding wrote are kept as they are.
function applySyntheticPreset(cfg: EasyConfig, primaryModelRef?: string): EasyConfig {
  const defaultModelRef = syntheticDefaultModelRef();
  return applyProviderConfigWithModelCatalogPreset(cfg, {
    providerId: SYNTHETIC_PROVIDER_ID,
    api: "openai-completions",
    baseUrl: SYNTHETIC_BASE_URL,
    catalogModels: [],
    // The recommended model joins the model allowlist, with no label.
    aliases: defaultModelRef ? [defaultModelRef] : [],
    primaryModelRef,
  });
}

export function applySyntheticProviderConfig(cfg: EasyConfig): EasyConfig {
  return applySyntheticPreset(cfg);
}

export function applySyntheticConfig(cfg: EasyConfig): EasyConfig {
  return applySyntheticPreset(cfg, syntheticDefaultModelRef());
}
