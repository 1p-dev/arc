import { loadProviderUsageSummary } from "../../infra/provider-usage.load.js";
import { resolveUsageProviderId } from "../../infra/provider-usage.shared.js";
import type { UsageProviderId } from "../../infra/provider-usage.types.js";
import type { UsageProvider } from "./types.js";

/**
 * The usage provider: a provider's own link to its live usage meter. Built ON
 * the existing usage subsystem -- `getUsageNow` calls the one public live entry
 * point `loadProviderUsageSummary` narrowed to a single provider, which resolves
 * credentials itself (Claude bearer, Codex ChatGPT-Account-Id, ...). We never
 * call the per-provider fetchers directly and never add a second usage code
 * path; this is just the cooldown-facing interface over what already exists.
 *
 * Loop-safety lives HERE, not in the caller: every instance caps real calls to
 * one per minute per provider (single-flight + a 60s cache), so any number of
 * failures -- or a runaway loop -- makes at most one outbound usage request a
 * minute and otherwise returns the freshest snapshot it already has.
 */

/** Matches `loadProviderUsageSummary`; injectable so the throttle is unit-tested. */
export type UsageSummaryLoader = typeof loadProviderUsageSummary;

/** At most one live usage call per provider per this window. */
export const USAGE_MIN_INTERVAL_MS = 60_000;

/**
 * Build a usage provider for a known usage-meter provider id. `load` is injected
 * for tests; production uses the real loader via `usageProviderFor`. State is
 * held in the closure, so a single instance per provider carries the throttle
 * across calls.
 */
export function createUsageProvider(
  usageId: UsageProviderId,
  load: UsageSummaryLoader,
): UsageProvider {
  let lastSnapshot: Awaited<ReturnType<UsageProvider["getUsageNow"]>> = null;
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  let inFlight: ReturnType<UsageProvider["getUsageNow"]> | null = null;

  return {
    async getUsageNow(now) {
      // Coalesce concurrent callers onto one in-flight request.
      if (inFlight) {
        return inFlight;
      }
      // Within the throttle window, serve the freshest snapshot we have (which
      // may be null if the last read failed) without a new outbound call.
      if (now - lastAttemptAt < USAGE_MIN_INTERVAL_MS) {
        return lastSnapshot;
      }
      lastAttemptAt = now;
      inFlight = (async () => {
        try {
          const summary = await load({ providers: [usageId], now });
          const snapshot =
            summary.providers.find((p) => resolveUsageProviderId(p.provider) === usageId) ?? null;
          lastSnapshot = snapshot;
          return snapshot;
        } catch {
          // Fail-open: an unreadable meter must never cool a provider down.
          lastSnapshot = null;
          return null;
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },
  };
}

/** Test seam: override the loader and reset memoised instances. */
let loaderOverride: UsageSummaryLoader | null = null;
const instances = new Map<UsageProviderId, UsageProvider>();

export function setUsageLoaderForTests(load: UsageSummaryLoader | null): void {
  loaderOverride = load;
  instances.clear();
}

/**
 * The provider's link to its usage meter, or null if it has none. `null` is the
 * gate the cooldown path keys on: provider with a usage provider -> meter
 * cooldown; provider without -> generic. Instances are memoised per provider so
 * the throttle state persists across separate failures.
 */
export function usageProviderFor(providerType: string): UsageProvider | null {
  const usageId = resolveUsageProviderId(providerType);
  if (!usageId) {
    return null;
  }
  let instance = instances.get(usageId);
  if (!instance) {
    instance = createUsageProvider(usageId, loaderOverride ?? loadProviderUsageSummary);
    instances.set(usageId, instance);
  }
  return instance;
}
