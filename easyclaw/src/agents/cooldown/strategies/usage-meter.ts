import type { ProviderUsageSnapshot } from "../../../infra/provider-usage.types.js";
import type { CooldownContext, CooldownDecision, CooldownStrategy } from "../types.js";

/**
 * The strategy for providers that expose a real usage meter -- Claude and
 * ChatGPT (Codex). It reads the SAME normalised `UsageWindow[]` the existing
 * usage fetchers already produce (`provider-usage.fetch.claude.ts` /
 * `provider-usage.fetch.codex.ts`), so there is no second code path that talks to
 * a provider usage endpoint.
 *
 * Trip condition: a usage window at 100% utilisation -> cool down until that
 * window resets (`window.resetAt`). A weekly window maxed out gives a multi-day
 * cooldown; a 5-hour window gives a few hours. When more than one window is
 * maxed, the latest reset wins (you are blocked until the longest one lifts).
 *
 * Windows without a `resetAt` (e.g. Claude's per-model Sonnet/Opus shares) are
 * ignored: with no reset time we cannot bound a cooldown.
 */

/** Utilisation that counts as "over the limit". `usedPercent` is clamped 0..100. */
export const FULL_UTILIZATION = 100;

/**
 * Positive proof that a live meter has usable capacity again. At least one
 * bounded window must be readable, and every bounded window that is still in
 * force must be below the limit. Unbounded and expired windows are
 * inconclusive rather than evidence of recovery.
 */
export function usageSnapshotShowsAvailableCapacity(
  snapshot: ProviderUsageSnapshot | null,
  now: number,
): boolean {
  if (!snapshot) {
    return false;
  }
  const activeBoundedWindows = snapshot.windows.filter(
    (window) => typeof window.resetAt === "number" && window.resetAt > now,
  );
  return (
    activeBoundedWindows.length > 0 &&
    activeBoundedWindows.every((window) => window.usedPercent < FULL_UTILIZATION)
  );
}

function reasonForWindow(label: string): string {
  const normalized = label.trim().toLowerCase();
  if (normalized === "week" || normalized === "weekly") {
    return "weekly-limit";
  }
  return `${normalized || "usage"}-limit`;
}

export const usageMeterStrategy: CooldownStrategy = {
  id: "usage-meter",
  evaluate(ctx: CooldownContext): CooldownDecision | null {
    const windows = ctx.usage?.windows ?? [];
    let best: CooldownDecision | null = null;
    for (const window of windows) {
      if (window.usedPercent < FULL_UTILIZATION) {
        continue;
      }
      if (typeof window.resetAt !== "number" || window.resetAt <= ctx.now) {
        continue;
      }
      if (!best || window.resetAt > best.until) {
        best = {
          until: window.resetAt,
          reason: reasonForWindow(window.label),
        };
      }
    }
    return best;
  },
};
