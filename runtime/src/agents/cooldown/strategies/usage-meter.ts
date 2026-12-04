import type { ProviderUsageSnapshot, UsageWindow } from "../../../infra/provider-usage.types.js";
import type { CooldownContext, CooldownDecision, CooldownStrategy } from "../types.js";

/**
 * The strategy for providers that expose a real usage meter (such as Claude,
 * ChatGPT (Codex), and xAI). It reads the SAME normalised `UsageWindow[]` each
 * provider extension's `fetchUsageSnapshot` hook already produces (e.g.
 * `extensions/anthropic/usage.ts`, `extensions/openai/usage.ts`), so there is
 * no second code path that talks to a provider usage endpoint.
 *
 * Trip condition: a maxed window AND nothing else can serve. A usage window at
 * 100% utilisation cools the account down until that window resets
 * (`window.resetAt`): a weekly window maxed out gives a multi-day cooldown, a
 * 5-hour window a few hours, and when more than one window is maxed the latest
 * reset wins (you are blocked until the longest one lifts). But an Anthropic
 * subscription with extra usage (usage credits) keeps being served past 100%,
 * so `usage.extraUsage.canServe` cancels the trip outright -- benching an
 * account the provider is happily serving costs the user their own credits.
 *
 * Supplemental model or feature windows are ignored even when they expose a
 * reset time: exhausting Fable 5, Spark, or code review still leaves the main
 * account usable. Other windows without a `resetAt` are also ignored because
 * their cooldown cannot be bounded.
 */

/** Utilisation that counts as "over the limit". `usedPercent` is clamped 0..100. */
export const FULL_UTILIZATION = 100;

/**
 * A blocked window counts against capacity only while it is account-wide and has a time still ahead. An untimed block
 * is what CLIProxyAPI reports when one model is blocked (its `quota_blocked` is true for any blocked model, with no
 * `next_retry_after`), and a supplemental window blocks only its own model: neither may bench the whole account, or
 * the account's other models fall through to pay per use (review-739-billing P1).
 */
function windowBlockedUntilLater(window: UsageWindow, now: number): boolean {
  if (window.blocked !== true || window.accountWide === false) {
    return false;
  }
  return [window.retryAt, window.resetAt].some((at) => typeof at === "number" && Number.isFinite(at) && at > now);
}

/**
 * Positive proof that a live meter has usable capacity again. At least one
 * bounded window must be readable, and then either extra usage can pay for the
 * next request or every bounded window still in force is below the limit.
 * Unbounded and expired windows are inconclusive rather than evidence of
 * recovery.
 */
export function usageSnapshotShowsAvailableCapacity(snapshot: ProviderUsageSnapshot | null, now: number): boolean {
  if (
    !snapshot ||
    (snapshot.resting && snapshot.resting.until > now) ||
    (snapshot.externalCooldown && snapshot.externalCooldown.until > now)
  ) {
    return false;
  }
  const activeBoundedWindows = snapshot.windows.filter(
    (window) =>
      window.accountWide !== false &&
      ((typeof window.resetAt === "number" && window.resetAt > now) ||
        // cpa-key-billing one-off trial windows have no resetAt (they do not reset),
        // yet carry authoritative usedPercent/blocked capacity so a top-up clears cooldown.
        (snapshot.usageKind === "cpa-key-billing" &&
          window.resetAt === undefined &&
          Number.isFinite(window.usedPercent))),
  );
  if (activeBoundedWindows.length === 0) {
    return false;
  }
  if (snapshot.extraUsage?.canServe === true) {
    return true;
  }
  if (
    snapshot.windows.some(
      (window) =>
        windowBlockedUntilLater(window, now) ||
        (snapshot.usageKind === "cpa-key-billing" && window.accountWide !== false && window.blocked === true),
    )
  ) {
    return false;
  }
  return activeBoundedWindows.every((window) => window.usedPercent < FULL_UTILIZATION);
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
    // Extra usage pays past a maxed window, so there is nothing to cool down.
    if (ctx.usage?.extraUsage?.canServe === true) {
      return null;
    }
    const windows = ctx.usage?.windows ?? [];
    let best: CooldownDecision | null = null;
    for (const window of windows) {
      if (window.accountWide === false) {
        continue;
      }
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
