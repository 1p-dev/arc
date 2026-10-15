import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyProviderConfigWithModelCatalogPreset,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { HUGGINGFACE_BASE_URL, HUGGINGFACE_PROVIDER_ID } from "./provider-catalog.js";

/** `huggingface/<id>` of Hugging Face's recommended catalogue row, read when onboarding runs; undefined seeds no model. */
export function huggingfaceDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(HUGGINGFACE_PROVIDER_ID);
}

// The connection, and the recommended model in the allowlist. The models come
// from the curated catalogue through the per-run registry, so onboarding writes
// no model rows into the config: a config row would win resolution over the
// catalogue and keep its price and window after the catalogue moves on. Rows an
// older onboarding wrote are kept as they are.
function applyHuggingfacePreset(cfg: PlayerOneConfig, primaryModelRef?: string): PlayerOneConfig {
  const defaultModelRef = huggingfaceDefaultModelRef();
  return applyProviderConfigWithModelCatalogPreset(cfg, {
    providerId: HUGGINGFACE_PROVIDER_ID,
    api: "openai-completions",
    baseUrl: HUGGINGFACE_BASE_URL,
    catalogModels: [],
    // The recommended model joins the model allowlist, with no label.
    aliases: defaultModelRef ? [defaultModelRef] : [],
    primaryModelRef,
  });
}

export function applyHuggingfaceProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyHuggingfacePreset(cfg);
}

export function applyHuggingfaceConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyHuggingfacePreset(cfg, huggingfaceDefaultModelRef());
}
