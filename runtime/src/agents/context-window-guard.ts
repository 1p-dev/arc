import {
  curatedCanonicalContextWindowMatch,
  curatedContextWindow,
  isCuratedProvider,
} from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { normalizeProviderId } from "./provider-id.js";
import { getDiscoveredModelMetadata } from "./providers/router-feature-carry.js";

export const CONTEXT_WINDOW_HARD_MIN_TOKENS = 16_000;
export const CONTEXT_WINDOW_WARN_BELOW_TOKENS = 32_000;

export type ContextWindowSource = "model" | "modelsConfig" | "catalog" | "agentContextTokens" | "default";

export type ContextWindowInfo = {
  tokens: number;
  source: ContextWindowSource;
  /** True when neither config, provider discovery, nor the curated catalogue established the real window. */
  estimated?: boolean;
};

function normalizePositiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  const int = Math.floor(value);
  return int > 0 ? int : null;
}

type ConfiguredModelEntry = { id?: string; contextWindow?: number; contextWindowKnown?: boolean };
type ConfiguredProviderEntry = { models?: ConfiguredModelEntry[] };

function resolveConfiguredProviderModelWindow(
  cfg: PlayerOneConfig | undefined,
  provider: string,
  modelId: string,
): number | null {
  const providers = cfg?.models?.providers as Record<string, ConfiguredProviderEntry | undefined> | undefined;
  if (!providers || !provider.trim() || !modelId.trim()) {
    return null;
  }
  const findInProviders = (matchesProvider: (id: string) => boolean): number | null => {
    for (const [providerId, providerEntry] of Object.entries(providers)) {
      if (!matchesProvider(providerId) || !Array.isArray(providerEntry?.models)) {
        continue;
      }
      const match = providerEntry.models.find((m) => m?.id === modelId);
      if (match?.contextWindowKnown === false) {
        continue;
      }
      const tokens = normalizePositiveInt(match?.contextWindow); // secret-scan-ok -- token count
      if (tokens !== null) {
        return tokens;
      }
    }
    return null;
  };
  const exact = findInProviders((id) => id.trim().toLowerCase() === provider.trim().toLowerCase());
  if (exact !== null) {
    return exact;
  }
  const normalized = normalizeProviderId(provider);
  return findInProviders((id) => normalizeProviderId(id) === normalized);
}

export function resolveContextWindowInfo(params: {
  cfg: PlayerOneConfig | undefined;
  provider: string;
  modelId: string;
  modelContextWindow?: number;
  /** Explicit override for whether `modelContextWindow` is real (false = discovery placeholder). */
  modelContextWindowKnown?: boolean;
  defaultTokens: number;
}): ContextWindowInfo {
  const fromModelsConfig = resolveConfiguredProviderModelWindow(params.cfg, params.provider, params.modelId);
  const discoveredMeta = getDiscoveredModelMetadata(params.provider, params.modelId);
  const modelWindowKnown = params.modelContextWindowKnown ?? discoveredMeta?.contextWindowKnown !== false;
  const fromModel = modelWindowKnown ? normalizePositiveInt(params.modelContextWindow) : null;
  const fromCatalog = (() => {
    if (fromModelsConfig || fromModel) {
      return null;
    }
    const direct = normalizePositiveInt(curatedContextWindow(params.provider, params.modelId));
    if (direct !== null) {
      return direct;
    }
    if (!isCuratedProvider(params.provider)) {
      return normalizePositiveInt(curatedCanonicalContextWindowMatch(params.modelId)?.contextWindow);
    }
    return null;
  })();

  const baseInfo: ContextWindowInfo = fromModelsConfig
    ? { tokens: fromModelsConfig, source: "modelsConfig" } // secret-scan-ok -- token count
    : fromModel
      ? { tokens: fromModel, source: "model" }
      : fromCatalog
        ? { tokens: fromCatalog, source: "catalog" } // secret-scan-ok -- token count
        : { tokens: Math.floor(params.defaultTokens), source: "default", estimated: true }; // secret-scan-ok -- token count

  const capTokens = normalizePositiveInt(params.cfg?.agents?.defaults?.contextTokens);
  if (capTokens && capTokens < baseInfo.tokens) {
    return {
      tokens: capTokens,
      source: "agentContextTokens",
      ...(baseInfo.estimated ? { estimated: true } : {}),
    };
  }

  return baseInfo;
}

export type ContextWindowGuardResult = ContextWindowInfo & {
  shouldWarn: boolean;
  shouldBlock: boolean;
};

export function evaluateContextWindowGuard(params: {
  info: ContextWindowInfo;
  warnBelowTokens?: number;
  hardMinTokens?: number;
}): ContextWindowGuardResult {
  const warnBelow = Math.max(1, Math.floor(params.warnBelowTokens ?? CONTEXT_WINDOW_WARN_BELOW_TOKENS));
  const hardMin = Math.max(1, Math.floor(params.hardMinTokens ?? CONTEXT_WINDOW_HARD_MIN_TOKENS));
  const tokens = Math.max(0, Math.floor(params.info.tokens));
  return {
    ...params.info,
    tokens,
    shouldWarn: tokens > 0 && tokens < warnBelow,
    shouldBlock: tokens > 0 && tokens < hardMin,
  };
}
