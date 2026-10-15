import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyProviderConfigWithDefaultModelsPreset,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import {
  QIANFAN_BASE_URL,
  QIANFAN_PROVIDER_ID,
  QIANFAN_TOKEN_PLAN_BASE_URL,
  QIANFAN_TOKEN_PLAN_PROVIDER_ID,
} from "./provider-catalog.js";

// Onboarding writes the connection only (base URL and adapter), never model
// rows: the curated catalogue is the only model source, and a row copied into
// the config would win resolution over it and go stale. The default is the
// provider's recommended row, read when onboarding runs; per-token Qianfan has
// none until its CNY rows come, so it seeds no model.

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

export function applyQianfanProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, { providerId: QIANFAN_PROVIDER_ID, baseUrl: QIANFAN_BASE_URL });
}

export function applyQianfanConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, {
    providerId: QIANFAN_PROVIDER_ID,
    baseUrl: QIANFAN_BASE_URL,
    primaryModelRef: curatedDefaultModelRef(QIANFAN_PROVIDER_ID),
  });
}

export function applyQianfanTokenPlanProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, { providerId: QIANFAN_TOKEN_PLAN_PROVIDER_ID, baseUrl: QIANFAN_TOKEN_PLAN_BASE_URL });
}

export function applyQianfanTokenPlanConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, {
    providerId: QIANFAN_TOKEN_PLAN_PROVIDER_ID,
    baseUrl: QIANFAN_TOKEN_PLAN_BASE_URL,
    primaryModelRef: curatedDefaultModelRef(QIANFAN_TOKEN_PLAN_PROVIDER_ID),
  });
}
