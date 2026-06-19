import type { OpenClawConfig } from "../../config/config.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isProfileInUsageCooldown, markProfileUsageCooldown } from "../auth-profiles/usage.js";
import { emitCooldownEvent } from "./events.js";
import { genericStrategy } from "./strategies/generic.js";
import { usageMeterStrategy } from "./strategies/usage-meter.js";
import type { RateLimitEvent, UsageProvider } from "./types.js";

/**
 * The cooldown decision path for the ACCOUNT (auth profile) that just hit a
 * genuine rate-limit. State is the existing per-account auth-profile store
 * (`usageStats[profileId].usageCooldownUntil`), NOT a provider-level row:
 * cooling one account is exactly what makes the existing auth-profile rotation
 * serve the same model from a SIBLING account, and only fall back to another
 * model once EVERY account of the provider is cooled. The provider is never
 * "cooled" -- it is unusable only as an emergent result of all its accounts.
 *
 *  - Meter account (links a UsageProvider): confirm live with getUsageNow()
 *    FIRST -- cool only when a fresh read shows a window at 100%, cooling until
 *    that window resets. A read that PROVES the account is under limit is
 *    healthy and stops here (it must not fall through to the burst path). An
 *    UNREADABLE read (no creds / timeout / no bounded window) falls through to
 *    the generic burst path. Recovery needs no explicit lift: the cooldown
 *    expires with its own window, and a later successful use resets it.
 *  - Non-meter account: cool on a genuine rate-limit burst.
 *
 * Per operator decision B the write is NOT bypassed for the aggregators
 * (openrouter/kilocode): a confirmed burst cools those accounts too -- see
 * `markProfileUsageCooldown` / `isProfileInCooldown`.
 */

export interface ProviderCooldownInput {
  /** Provider type (anthropic / openai-codex / openrouter / ...). */
  provider: string;
  /** The failing account: an auth-profile id, e.g. "anthropic:work". */
  profileId: string;
  /** The auth-profile store: pre-checked for an existing cooldown, written on cool. */
  store: AuthProfileStore;
  now: number;
  /** Genuine rate-limit events for this ACCOUNT (non-meter / fallback path). */
  rateLimitEvents?: readonly RateLimitEvent[];
  agentDir?: string;
  cfg?: OpenClawConfig;
}

/** Positive proof from a fresh snapshot that the account is NOT at a limit: a
 *  window with a future reset and usedPercent < 100. An empty/error snapshot is
 *  inconclusive -- it never clears a cooldown and never blocks the generic
 *  fallback. */
function showsUnderLimit(snapshot: ProviderUsageSnapshot | null, now: number): boolean {
  if (!snapshot) {
    return false;
  }
  return snapshot.windows.some(
    (w) => typeof w.resetAt === "number" && w.resetAt > now && w.usedPercent < 100,
  );
}

async function coolGeneric(input: ProviderCooldownInput): Promise<boolean> {
  const { provider, profileId, store, now, agentDir } = input;
  const decision = genericStrategy.evaluate({
    providerId: provider,
    providerType: provider,
    now,
    rateLimitEvents: input.rateLimitEvents,
  });
  if (!decision) {
    return false;
  }
  await markProfileUsageCooldown({
    store,
    profileId,
    until: decision.until,
    reason: decision.reason,
    agentDir,
  });
  emitCooldownEvent({ type: "set", profileId, provider, until: decision.until, reason: decision.reason });
  return true;
}

/**
 * Evaluate and persist an account's usage cooldown after a genuine rate-limit.
 * Returns true when a cooldown is now in force for the account. `usage` is the
 * account's linked usage meter (null for non-meter accounts); the coordinator
 * resolves it and tests inject a fake.
 *
 * Designed to run INSIDE the per-account single-flight (see `on-failure.ts`):
 * the cheap pre-check below short-circuits a concurrent or follow-up failure
 * with no usage call and no write once the account is already cooled.
 */
export async function applyProviderCooldownOnFailure(
  input: ProviderCooldownInput,
  usage: UsageProvider | null,
): Promise<boolean> {
  const { provider, profileId, store, now, agentDir } = input;

  // Cheap pre-check: if a USAGE cooldown is already in force for this account,
  // the work the first failing session did stands -- no usage call, no write.
  // Deliberately checks only `usageCooldownUntil`, NOT the transient failover
  // backoff: `markAuthProfileFailure` sets a short transient `cooldownUntil` on
  // this same rate-limit just before us, so checking the full isProfileInCooldown
  // would always short-circuit and we'd never write the usage/burst cooldown.
  if (isProfileInUsageCooldown(store, profileId, now)) {
    return true;
  }

  if (usage) {
    const snapshot = await usage.getUsageNow(now);
    const decision = usageMeterStrategy.evaluate({
      providerId: provider,
      providerType: provider,
      now,
      usage: snapshot,
    });
    if (decision) {
      await markProfileUsageCooldown({
        store,
        profileId,
        until: decision.until,
        reason: decision.reason,
        agentDir,
      });
      emitCooldownEvent({
        type: "set",
        profileId,
        provider,
        until: decision.until,
        reason: decision.reason,
      });
      return true;
    }
    // A fresh, authoritative read that PROVES the account is under limit is
    // healthy: stop here, do not fall through to the burst path.
    if (showsUnderLimit(snapshot, now)) {
      return false;
    }
    // Unreadable meter (null / empty / no bounded window) -> generic burst path.
    return coolGeneric(input);
  }

  return coolGeneric(input);
}
