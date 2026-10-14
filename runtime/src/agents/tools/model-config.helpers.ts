import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAgentModelFallbackValues, resolveAgentModelPrimaryValue } from "../../config/model-input.js";
import type { AgentModelConfig } from "../../config/types.agents-shared.js";
import { hasStaticProviderAuth } from "../model-auth.js";
import { resolveConfiguredModelRef } from "../model-selection.js";

export type ToolModelConfig = { primary?: string; fallbacks?: string[] };

export function hasToolModelConfig(model: ToolModelConfig | undefined): boolean {
  return Boolean(model?.primary?.trim() || (model?.fallbacks ?? []).some((entry) => entry.trim().length > 0));
}

/**
 * The instance's default model, as the router resolves it; undefined without a
 * config or with no provider connected. A tool that ranks candidates by the
 * default's provider then ranks them by catalogue order alone.
 */
export function resolveDefaultModelRef(cfg?: PlayerOneConfig): { provider: string; model: string } | undefined {
  return cfg ? resolveConfiguredModelRef({ cfg }) : undefined;
}

export function hasAuthForProvider(params: { provider: string; agentDir?: string; cfg?: PlayerOneConfig }): boolean {
  return hasStaticProviderAuth(params);
}

export function coerceToolModelConfig(model?: AgentModelConfig): ToolModelConfig {
  const primary = resolveAgentModelPrimaryValue(model);
  const fallbacks = resolveAgentModelFallbackValues(model);
  return {
    ...(primary?.trim() ? { primary: primary.trim() } : {}),
    ...(fallbacks.length > 0 ? { fallbacks } : {}),
  };
}

export function buildToolModelConfigFromCandidates(params: {
  explicit: ToolModelConfig;
  agentDir?: string;
  cfg?: PlayerOneConfig;
  candidates: Array<string | null | undefined>;
}): ToolModelConfig | null {
  if (hasToolModelConfig(params.explicit)) {
    return params.explicit;
  }

  const deduped: string[] = [];
  for (const candidate of params.candidates) {
    const trimmed = candidate?.trim();
    if (!trimmed || !trimmed.includes("/")) {
      continue;
    }
    const provider = trimmed.slice(0, trimmed.indexOf("/")).trim();
    if (!provider || !hasAuthForProvider({ provider, agentDir: params.agentDir, cfg: params.cfg })) {
      continue;
    }
    if (!deduped.includes(trimmed)) {
      deduped.push(trimmed);
    }
  }

  if (deduped.length === 0) {
    return null;
  }

  return {
    primary: deduped[0],
    ...(deduped.length > 1 ? { fallbacks: deduped.slice(1) } : {}),
  };
}
