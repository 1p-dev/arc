import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyProviderConfigWithDefaultModelsPreset,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { VOLCENGINE_PLAN_BASE_URL, VOLCENGINE_PLAN_PROVIDER_ID } from "./provider-catalog.js";

// Onboarding writes the Coding Plan's connection only (base URL and adapter),
// never model rows: the curated catalogue is the plan's only model source, and
// a row copied into the config would win resolution over it and go stale. The
// default is the plan's recommended row, read when onboarding runs.

/** `volcengine-plan/<recommended row>`, or undefined when the catalogue has no Coding Plan row. */
export function volcenginePlanDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(VOLCENGINE_PLAN_PROVIDER_ID);
}

function applyPlanConnection(cfg: PlayerOneConfig, primaryModelRef?: string): PlayerOneConfig {
  return applyProviderConfigWithDefaultModelsPreset(cfg, {
    providerId: VOLCENGINE_PLAN_PROVIDER_ID,
    api: "openai-completions",
    baseUrl: VOLCENGINE_PLAN_BASE_URL,
    defaultModels: [],
    primaryModelRef,
  });
}

export function applyVolcenginePlanProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyPlanConnection(cfg);
}

export function applyVolcenginePlanConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyPlanConnection(cfg, volcenginePlanDefaultModelRef());
}
