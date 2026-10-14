import { KILOCODE_BASE_URL, KILOCODE_DEFAULT_MODEL_REF } from "player-one/plugin-sdk/provider-models";
import { createModelCatalogPresetAppliers, type PlayerOneConfig } from "player-one/plugin-sdk/provider-onboard";
import { buildKilocodeProvider } from "./provider-catalog.js";

export { KILOCODE_BASE_URL, KILOCODE_DEFAULT_MODEL_REF };

const kilocodePresetAppliers = createModelCatalogPresetAppliers({
  primaryModelRef: KILOCODE_DEFAULT_MODEL_REF,
  resolveParams: (_cfg: PlayerOneConfig) => ({
    providerId: "kilocode",
    api: "openai-completions",
    baseUrl: KILOCODE_BASE_URL,
    catalogModels: buildKilocodeProvider().models ?? [],
    aliases: [{ modelRef: KILOCODE_DEFAULT_MODEL_REF, alias: "Kilo Gateway" }],
  }),
});

export function applyKilocodeProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return kilocodePresetAppliers.applyProviderConfig(cfg);
}

export function applyKilocodeConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return kilocodePresetAppliers.applyConfig(cfg);
}
