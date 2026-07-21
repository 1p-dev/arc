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

export type EngramCapacityDependencies = {
  loadConfig?: typeof loadConfig;
  resolveRoute?: typeof resolveRoute;
  loadProviderUsageSummaryCached?: typeof loadProviderUsageSummaryCached;
};

export function evaluateEngramCapacity(params: {
  provider: string;
  reservePercent: number;
  summary: UsageSummary;
}): EngramCapacityDecision {
  const usageProvider = resolveUsageProviderId(params.provider);
  if (!usageProvider) {
    return { paused: false, provider: params.provider, reason: null };
  }
  const snapshots = params.summary.providers.filter(
    (snapshot) => snapshot.provider === usageProvider,
  );
  // Unknown, errored or unmetered capacity is not evidence that Engram should
  // stop. The model runner still owns ordinary account rotation and fallback.
  if (
    snapshots.length === 0 ||
    snapshots.some((snapshot) => snapshot.error || snapshot.windows.length === 0)
  ) {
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
      ? `Every metered ${params.provider} account is inside the ${params.reservePercent}% Engram reserve.`
      : null,
  };
}

export async function getEngramCapacityDecision(
  reservePercent: number,
  dependencies: EngramCapacityDependencies = {},
): Promise<EngramCapacityDecision> {
  let provider = "unknown";
  try {
    provider = (dependencies.resolveRoute ?? resolveRoute)({
      cfg: (dependencies.loadConfig ?? loadConfig)(),
      // Engram sessions use agent:engram:sleep:<slug>:<queue-id>. Capacity
      // admission must evaluate the same agent + scope rule as the real run.
      context: { agentId: "engram", scope: "sleep" },
    }).primary.provider;
    const summary = await (
      dependencies.loadProviderUsageSummaryCached ?? loadProviderUsageSummaryCached
    )();
    return evaluateEngramCapacity({ provider, reservePercent, summary });
  } catch {
    return { paused: false, provider, reason: null };
  }
}
