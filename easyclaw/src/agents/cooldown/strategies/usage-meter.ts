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
          scope: window.label,
        };
      }
    }
    return best;
  },
};
