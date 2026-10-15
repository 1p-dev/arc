import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyProviderConfigWithDefaultModelsPreset,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import {
  MODELSTUDIO_API_BASE_URL,
  MODELSTUDIO_API_PROVIDER_ID,
  MODELSTUDIO_CODING_PLAN_BASE_URLS,
  MODELSTUDIO_PROVIDER_ID,
} from "./provider-catalog.js";

// Onboarding writes the connection only (base URL and adapter), never model
// rows: the curated catalogue is the providers' only model source, and a row
// copied into the config would win resolution over it and go stale. The
// default is the provider's recommended row, read when onboarding runs.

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

/** The Coding Plan, international endpoint. */
export function applyModelStudioProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, { providerId: MODELSTUDIO_PROVIDER_ID, baseUrl: MODELSTUDIO_CODING_PLAN_BASE_URLS.intl });
}

export function applyModelStudioConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, {
    providerId: MODELSTUDIO_PROVIDER_ID,
    baseUrl: MODELSTUDIO_CODING_PLAN_BASE_URLS.intl,
    primaryModelRef: curatedDefaultModelRef(MODELSTUDIO_PROVIDER_ID),
  });
}

/** The Coding Plan, China endpoint. */
export function applyModelStudioProviderConfigCn(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, { providerId: MODELSTUDIO_PROVIDER_ID, baseUrl: MODELSTUDIO_CODING_PLAN_BASE_URLS.cn });
}

export function applyModelStudioConfigCn(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, {
    providerId: MODELSTUDIO_PROVIDER_ID,
    baseUrl: MODELSTUDIO_CODING_PLAN_BASE_URLS.cn,
    primaryModelRef: curatedDefaultModelRef(MODELSTUDIO_PROVIDER_ID),
  });
}

/** Pay as you go, International (Singapore). */
export function applyModelStudioApiProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, { providerId: MODELSTUDIO_API_PROVIDER_ID, baseUrl: MODELSTUDIO_API_BASE_URL });
}

export function applyModelStudioApiConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyConnection(cfg, {
    providerId: MODELSTUDIO_API_PROVIDER_ID,
    baseUrl: MODELSTUDIO_API_BASE_URL,
    primaryModelRef: curatedDefaultModelRef(MODELSTUDIO_API_PROVIDER_ID),
  });
}
