import type { PlayerOneConfig } from "../config/config.js";
import { applyProviderConfigWithDefaultModels } from "../plugins/provider-onboarding-config.js";

export const LITELLM_BASE_URL = "http://localhost:4000";

/**
 * Register a LiteLLM proxy. LiteLLM is an endpoint the operator runs, so its
 * models are the operator's own: onboarding records the endpoint and seeds no
 * model and no default. The operator names the model to use
 * (`litellm/<model>`), as for any self-hosted endpoint. Models the config
 * already lists for the provider are kept.
 */
export function applyLitellmProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const existingProvider = cfg.models?.providers?.litellm as { baseUrl?: unknown } | undefined;
  const resolvedBaseUrl = typeof existingProvider?.baseUrl === "string" ? existingProvider.baseUrl.trim() : "";

  return applyProviderConfigWithDefaultModels(cfg, {
    agentModels: { ...cfg.agents?.defaults?.models },
    providerId: "litellm",
    api: "openai-completions",
    baseUrl: resolvedBaseUrl || LITELLM_BASE_URL,
    defaultModels: [],
  });
}

/** The full LiteLLM onboarding: the same registration, and no default model to set. */
export function applyLitellmConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  return applyLitellmProviderConfig(cfg);
}
