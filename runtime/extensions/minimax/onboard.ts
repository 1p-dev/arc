import { curatedDefaultModelRef } from "easy/plugin-sdk/provider-models";
import { applyProviderConfigWithDefaultModelsPreset, type EasyConfig } from "easy/plugin-sdk/provider-onboard";
import {
  MINIMAX_BASE_URL,
  MINIMAX_CN_BASE_URL,
  MINIMAX_PORTAL_PROVIDER_ID,
  MINIMAX_PROVIDER_ID,
} from "./provider-catalog.js";

// Onboarding writes the connection only (base URL, adapter and the Bearer
// header MiniMax recommends), never model rows: the curated catalogue is the
// providers' only model source, and a row copied into the config would win
// resolution over it and go stale. The default is the provider's recommended
// row, read when onboarding runs; pay as you go also keeps its "Minimax" alias
// on that row.

export type MinimaxRegion = "global" | "cn";

function applyConnection(
  cfg: EasyConfig,
  params: { providerId: string; baseUrl: string; primaryModelRef?: string; alias?: string },
): EasyConfig {
  const defaultRef = curatedDefaultModelRef(params.providerId);
  const next = applyProviderConfigWithDefaultModelsPreset(cfg, {
    providerId: params.providerId,
    api: "anthropic-messages",
    baseUrl: params.baseUrl,
    defaultModels: [],
    ...(params.alias && defaultRef ? { aliases: [{ modelRef: defaultRef, alias: params.alias }] } : {}),
    primaryModelRef: params.primaryModelRef,
  });
  const provider = next.models?.providers?.[params.providerId];
  if (!provider) {
    return next;
  }
  return {
    ...next,
    models: {
      ...next.models,
      providers: { ...next.models?.providers, [params.providerId]: { ...provider, authHeader: true } },
    },
  };
}

/** Pay as you go, on MiniMax's global platform. */
export function applyMinimaxApiProviderConfig(cfg: EasyConfig): EasyConfig {
  return applyConnection(cfg, { providerId: MINIMAX_PROVIDER_ID, baseUrl: MINIMAX_BASE_URL, alias: "Minimax" });
}

export function applyMinimaxApiConfig(cfg: EasyConfig): EasyConfig {
  return applyConnection(cfg, {
    providerId: MINIMAX_PROVIDER_ID,
    baseUrl: MINIMAX_BASE_URL,
    alias: "Minimax",
    primaryModelRef: curatedDefaultModelRef(MINIMAX_PROVIDER_ID),
  });
}

function tokenPlanBaseUrl(region: MinimaxRegion): string {
  return region === "cn" ? MINIMAX_CN_BASE_URL : MINIMAX_BASE_URL;
}

/** The Token Plan with a Subscription Key, on the global or China host. */
export function applyMinimaxTokenPlanProviderConfig(cfg: EasyConfig, region: MinimaxRegion = "global"): EasyConfig {
  return applyConnection(cfg, { providerId: MINIMAX_PORTAL_PROVIDER_ID, baseUrl: tokenPlanBaseUrl(region) });
}

export function applyMinimaxTokenPlanConfig(cfg: EasyConfig, region: MinimaxRegion = "global"): EasyConfig {
  return applyConnection(cfg, {
    providerId: MINIMAX_PORTAL_PROVIDER_ID,
    baseUrl: tokenPlanBaseUrl(region),
    primaryModelRef: curatedDefaultModelRef(MINIMAX_PORTAL_PROVIDER_ID),
  });
}
