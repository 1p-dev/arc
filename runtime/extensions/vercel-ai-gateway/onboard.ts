import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyProviderConfigWithModelCatalogPreset,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { VERCEL_AI_GATEWAY_BASE_URL, VERCEL_AI_GATEWAY_PROVIDER_ID } from "./provider-catalog.js";

/**
 * `vercel-ai-gateway/<id>` of the gateway's recommended catalogue row, read
 * when onboarding runs; undefined seeds no model.
 */
export function vercelAiGatewayDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(VERCEL_AI_GATEWAY_PROVIDER_ID);
}

// The connection, and the recommended model in the allowlist. The gateway's
// models come from the curated catalogue through the per-run registry, so
// onboarding writes no model rows into the config: a config row would win
// resolution over the catalogue and keep its price and window after the
// catalogue moves on. Rows an older onboarding wrote are kept as they are.
function applyVercelAiGatewayPreset(cfg: PlayerOneConfig, primaryModelRef?: string): PlayerOneConfig {
  const defaultModelRef = vercelAiGatewayDefaultModelRef();
  return applyProviderConfigWithModelCatalogPreset(cfg, {
    providerId: VERCEL_AI_GATEWAY_PROVIDER_ID,
    api: "anthropic-messages",
    baseUrl: VERCEL_AI_GATEWAY_BASE_URL,
    catalogModels: [],
    // The recommended model joins the model allowlist, with no label.
    aliases: defaultModelRef ? [defaultModelRef] : [],
    primaryModelRef,
  });
}

export function applyVercelAiGatewayProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyVercelAiGatewayPreset(cfg);
}

export function applyVercelAiGatewayConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyVercelAiGatewayPreset(cfg, vercelAiGatewayDefaultModelRef());
}
