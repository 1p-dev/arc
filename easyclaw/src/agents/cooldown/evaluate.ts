import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { clearCooldown, getActiveCooldown, setCooldown } from "./store.js";
import { genericStrategy } from "./strategies/generic.js";
import { usageMeterStrategy } from "./strategies/usage-meter.js";
import type { ActiveCooldown, RateLimitEvent, UsageProvider } from "./types.js";
import { usageProviderFor } from "./usage-provider.js";

/**
 * The cooldown decision path for a provider that just failed. There is no
 * registry: the provider's linked UsageProvider (or its absence) selects the
 * behaviour.
 *
 *  - Meter provider (links a UsageProvider): confirm live with getUsageNow()
 *    FIRST -- cool only when a fresh read shows a window at 100%, never on the
 *    delayed UI snapshot. If the fresh read instead disproves a limit, lift a
 *    cooldown the meter previously set.
 *  - Non-meter provider: cool on a genuine rate-limit burst (the events are
 *    already filtered to genuine limits in `failure-signal.ts`).
 */

export interface ProviderCooldownInput {
  providerId: string;
  providerType: string;
  now: number;
  /** Genuine rate-limit events for this provider (non-meter path only). */
  rateLimitEvents?: readonly RateLimitEvent[];
}

/** Meter cooldown reasons end with "-limit" (`reasonForWindow`); the generic
 *  burst reason ("rate-limit-burst") does not. A fresh meter read may only lift
 *  a cooldown the meter itself set. */
function isMeterReason(reason: string): boolean {
  return reason.endsWith("-limit");
}

/** Positive proof from a fresh snapshot that the provider is NOT at a limit: a
 *  window with a future reset and usedPercent < 100. An empty or error snapshot
 *  (no creds / timeout) is inconclusive and never clears a cooldown. */
function showsUnderLimit(snapshot: ProviderUsageSnapshot | null, now: number): boolean {
  if (!snapshot) {
    return false;
  }
  return snapshot.windows.some(
    (w) => typeof w.resetAt === "number" && w.resetAt > now && w.usedPercent < 100,
  );
}

/**
 * Evaluate and persist a provider's cooldown after a failure. Returns the active
 * cooldown if one is now in force, else null. `usage` defaults to the provider's
 * linked usage provider; tests inject a fake.
 */
export async function applyProviderCooldownOnFailure(
  input: ProviderCooldownInput,
  usage: UsageProvider | null = usageProviderFor(input.providerType),
): Promise<ActiveCooldown | null> {
  const { providerId, providerType, now } = input;

  if (usage) {
    const snapshot = await usage.getUsageNow(now);
    const decision = usageMeterStrategy.evaluate({ providerId, providerType, now, usage: snapshot });
    if (decision) {
      setCooldown(providerId, decision, now);
      return getActiveCooldown(providerId, now);
    }
    // A fresh, authoritative read that disproves a limit lifts a meter cooldown
    // we previously set. It never touches a generic rate-limit cooldown.
    if (showsUnderLimit(snapshot, now)) {
      const active = getActiveCooldown(providerId, now);
      if (active && isMeterReason(active.reason)) {
        clearCooldown(providerId);
      }
    }
    return null;
  }

  const decision = genericStrategy.evaluate({
    providerId,
    providerType,
    now,
    rateLimitEvents: input.rateLimitEvents,
  });
  if (decision) {
    setCooldown(providerId, decision, now);
    return getActiveCooldown(providerId, now);
  }
  return null;
}
