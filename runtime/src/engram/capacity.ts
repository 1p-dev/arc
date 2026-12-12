import { resolveAgentDir } from "../agents/agent-scope.js";
import { resolveContextTokensForModel } from "../agents/context.js";
import { hasAvailableAuthForProvider } from "../agents/model-auth.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { normalizeProviderId, parseModelRef } from "../agents/model-selection.js";
import { resolveRoute } from "../agents/routing/router.js";
import { loadConfig } from "../config/config.js";
import { loadProviderUsageSummaryCached } from "../infra/provider-usage.js";
import { resolveUsageProviderId } from "../infra/provider-usage.shared.js";
import type { UsageSummary } from "../infra/provider-usage.types.js";

export type EngramCapacityDecision = {
  paused: boolean;
  provider: string;
  reason: string | null;
};

export type EngramProviderReadinessDecision = {
  ready: boolean;
  provider: string | null;
  reason: string | null;
};

export type EngramCapacityDependencies = {
  loadConfig?: typeof loadConfig;
  resolveRoute?: typeof resolveRoute;
  loadProviderUsageSummaryCached?: typeof loadProviderUsageSummaryCached;
};

export type EngramProviderReadinessDependencies = {
  loadConfig?: typeof loadConfig;
  resolveRoute?: typeof resolveRoute;
  resolveAgentDir?: typeof resolveAgentDir;
  hasAvailableAuthForProvider?: typeof hasAvailableAuthForProvider;
};

export const ENGRAM_DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000;

export type EngramContextWindowDependencies = {
  loadConfig?: typeof loadConfig;
  resolveRoute?: typeof resolveRoute;
  resolveContextTokensForModel?: typeof resolveContextTokensForModel;
};

/**
 * Effective context window for Engram's sleep route: the smallest window across
 * the primary model and every configured fallback, so a run that falls back to
 * a smaller model cannot overflow either. Any model whose window is unknown
 * uses the conservative 200k default (still subject to `agents.defaults.contextTokens`).
 */
export function getEngramRouteContextWindowTokens(dependencies: EngramContextWindowDependencies = {}): number {
  try {
    const cfg = (dependencies.loadConfig ?? loadConfig)();
    const route = (dependencies.resolveRoute ?? resolveRoute)({
      cfg,
      context: { agentId: "engram", scope: "sleep" },
    });
    const resolveWindow = dependencies.resolveContextTokensForModel ?? resolveContextTokensForModel;
    const rawCap = cfg.agents?.defaults?.contextTokens;
    const contextTokensCap = typeof rawCap === "number" && Number.isFinite(rawCap) && rawCap > 0 ? rawCap : undefined;
    const refs: Array<{ provider: string; model: string }> = [];
    if (route.primary) {
      refs.push({ provider: route.primary.provider, model: route.primary.model });
    }
    for (const fallback of route.fallbacks) {
      const parsed = parseModelRef(splitTrailingAuthProfile(fallback).model, route.primary?.provider, cfg);
      if (parsed) {
        refs.push({ provider: parsed.provider, model: parsed.model });
      }
    }
    if (refs.length === 0) {
      return contextTokensCap !== undefined
        ? Math.min(ENGRAM_DEFAULT_CONTEXT_WINDOW_TOKENS, Math.trunc(contextTokensCap))
        : ENGRAM_DEFAULT_CONTEXT_WINDOW_TOKENS;
    }
    const windows: number[] = [];
    for (const ref of refs) {
      const /* secret-scan-ok -- context window token count */ tokens = resolveWindow({
        cfg,
        provider: ref.provider,
        model: ref.model,
        ...(contextTokensCap !== undefined ? { contextTokensCap } : {}),
        fallbackContextTokens: ENGRAM_DEFAULT_CONTEXT_WINDOW_TOKENS,
        allowAsyncLoad: false,
      });
      if (typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0) {
        windows.push(Math.trunc(tokens));
      } else {
        windows.push(
          contextTokensCap !== undefined
            ? Math.min(ENGRAM_DEFAULT_CONTEXT_WINDOW_TOKENS, Math.trunc(contextTokensCap))
            : ENGRAM_DEFAULT_CONTEXT_WINDOW_TOKENS,
        );
      }
    }
    if (windows.length > 0) {
      return Math.min(...windows);
    }
  } catch {
    // Fall back to the conservative 200k default when routing/config lookup fails.
  }
  return ENGRAM_DEFAULT_CONTEXT_WINDOW_TOKENS;
}

const PROVIDER_WAIT_REASON = "Engram is waiting for a connected model provider.";

export async function getEngramProviderReadinessDecision(
  dependencies: EngramProviderReadinessDependencies = {},
): Promise<EngramProviderReadinessDecision> {
  try {
    const cfg = (dependencies.loadConfig ?? loadConfig)();
    const route = (dependencies.resolveRoute ?? resolveRoute)({
      cfg,
      context: { agentId: "engram", scope: "sleep" },
    });
    // No route (no provider connected): no provider to be ready on, and the
    // decision below stays not ready, as with no authenticated provider.
    const providers = new Set(route.primary ? [route.primary.provider] : []);
    for (const fallback of route.fallbacks) {
      const parsed = parseModelRef(splitTrailingAuthProfile(fallback).model, route.primary?.provider, cfg);
      if (parsed) {
        providers.add(parsed.provider);
      }
    }
    const agentDir = (dependencies.resolveAgentDir ?? resolveAgentDir)(cfg, "engram");
    const hasAuth = dependencies.hasAvailableAuthForProvider ?? hasAvailableAuthForProvider;
    for (const provider of providers) {
      if (await hasAuth({ provider, cfg, agentDir })) {
        return { ready: true, provider, reason: null };
      }
    }
  } catch {
    // Admission is deliberately fail-closed. A later coordinator tick retries
    // after provider setup or routing state becomes available.
  }
  return { ready: false, provider: null, reason: PROVIDER_WAIT_REASON };
}

export function evaluateEngramCapacity(params: {
  provider: string;
  reservePercent: number;
  summary: UsageSummary;
}): EngramCapacityDecision {
  const usageProvider = resolveUsageProviderId(params.provider) ?? normalizeProviderId(params.provider);
  if (!usageProvider) {
    return { paused: false, provider: params.provider, reason: null };
  }
  const snapshots = params.summary.providers.filter(
    (snapshot) =>
      (resolveUsageProviderId(snapshot.provider) ?? normalizeProviderId(snapshot.provider)) === usageProvider,
  );
  // Unknown, errored or unmetered capacity is not evidence that Engram should
  // stop. The model runner still owns ordinary account rotation and fallback.
  if (snapshots.length === 0 || snapshots.some((snapshot) => snapshot.error || snapshot.windows.length === 0)) {
    return { paused: false, provider: params.provider, reason: null };
  }
  const threshold = 100 - Math.max(0, Math.min(100, params.reservePercent));
  const everyAccountLow = snapshots.every((snapshot) =>
    snapshot.windows.some((window) => window.usedPercent >= threshold),
  );
  return {
    paused: everyAccountLow,
    provider: params.provider,
    reason: everyAccountLow
      ? `Every metered ${params.provider} account for Engram's primary route is inside the ${params.reservePercent}% reserve.`
      : null,
  };
}

export async function getEngramCapacityDecision(
  reservePercent: number,
  dependencies: EngramCapacityDependencies = {},
): Promise<EngramCapacityDecision> {
  let provider = "unknown";
  try {
    const primary = (dependencies.resolveRoute ?? resolveRoute)({
      cfg: (dependencies.loadConfig ?? loadConfig)(),
      // Engram sessions use agent:engram:sleep:<slug>:<queue-id>. Capacity
      // admission must evaluate the same agent + scope rule as the real run.
      context: { agentId: "engram", scope: "sleep" },
    }).primary;
    if (!primary) {
      // No model at all: no provider's capacity to judge.
      return { paused: false, provider, reason: null };
    }
    provider = primary.provider;
    const summary = await (dependencies.loadProviderUsageSummaryCached ?? loadProviderUsageSummaryCached)();
    return evaluateEngramCapacity({ provider, reservePercent, summary });
  } catch {
    return { paused: false, provider, reason: null };
  }
}
