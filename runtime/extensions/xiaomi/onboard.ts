import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyProviderConfigWithDefaultModelsPreset,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import {
  XIAOMI_BASE_URL,
  XIAOMI_PROVIDER_ID,
  XIAOMI_TOKEN_PLAN_DEFAULT_BASE_URL,
  XIAOMI_TOKEN_PLAN_PROVIDER_ID,
} from "./provider-catalog.js";

// Onboarding writes the connection only (base URL and adapter), never model
// rows: the curated catalogue is the providers' only model source, and a row
// copied into the config would win resolution over it and go stale. The
// default is the provider's recommended row, read when onboarding runs.

/** `xiaomi/<recommended row>`, or undefined when the catalogue has no Xiaomi row. */
export function xiaomiDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(XIAOMI_PROVIDER_ID);
}

/** `xiaomi-token-plan/<recommended row>`, or undefined when the catalogue has no Token Plan row. */
export function xiaomiTokenPlanDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(XIAOMI_TOKEN_PLAN_PROVIDER_ID);
}

function applyConnection(
  cfg: PlayerOneConfig,
  params: { providerId: string; baseUrl: string; primaryModelRef?: string },
): PlayerOneConfig {
  return applyProviderConfigWithDefaultModelsPreset(cfg, {
    providerId: params.providerId,
    api: "openai-completions",
    baseUrl: params.baseUrl,
    defaultModels: [],
    primaryModelRef: params.primaryModelRef,
  });
}

/** A Token Plan key belongs to one regional host, so a base URL already in the config is the operator's region. */
function tokenPlanBaseUrl(cfg: PlayerOneConfig): string {
  return cfg.models?.providers?.[XIAOMI_TOKEN_PLAN_PROVIDER_ID]?.baseUrl?.trim() || XIAOMI_TOKEN_PLAN_DEFAULT_BASE_URL;
}

export function applyXiaomiProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, { providerId: XIAOMI_PROVIDER_ID, baseUrl: XIAOMI_BASE_URL });
}

export function applyXiaomiConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, {
    providerId: XIAOMI_PROVIDER_ID,
    baseUrl: XIAOMI_BASE_URL,
    primaryModelRef: xiaomiDefaultModelRef(),
  });
}

export function applyXiaomiTokenPlanProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, { providerId: XIAOMI_TOKEN_PLAN_PROVIDER_ID, baseUrl: tokenPlanBaseUrl(cfg) });
}

export function applyXiaomiTokenPlanConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, {
    providerId: XIAOMI_TOKEN_PLAN_PROVIDER_ID,
    baseUrl: tokenPlanBaseUrl(cfg),
    primaryModelRef: xiaomiTokenPlanDefaultModelRef(),
  });
}
