import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyAgentDefaultModelPrimary,
  applyProviderConfigWithModelCatalogPreset,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { CHUTES_BASE_URL, CHUTES_PROVIDER_ID } from "./provider-catalog.js";

/** `chutes/<id>` of Chutes' recommended catalogue row, read when onboarding runs; undefined seeds no model. */
export function chutesDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(CHUTES_PROVIDER_ID);
}

/**
 * The connection and the recommended model's allowlist entry, without changing
 * the default model. Chutes' models come from the curated catalogue through the
 * per-run registry, so onboarding writes no model rows into the config: a config
 * row would win resolution over the catalogue and keep its price and window
 * after the catalogue moves on. Rows an older onboarding wrote are kept as they
 * are.
 */
export function applyChutesProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const defaultModelRef = chutesDefaultModelRef();
  return applyProviderConfigWithModelCatalogPreset(cfg, {
    providerId: CHUTES_PROVIDER_ID,
    api: "openai-completions",
    baseUrl: CHUTES_BASE_URL,
    catalogModels: [],
    // The recommended model joins the model allowlist, with no label.
    aliases: defaultModelRef ? [defaultModelRef] : [],
  });
}

/** The connection, with Chutes' recommended row as the default model. */
export function applyChutesApiKeyConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const next = applyChutesProviderConfig(cfg);
  const primary = chutesDefaultModelRef();
  return primary ? applyAgentDefaultModelPrimary(next, primary) : next;
}
