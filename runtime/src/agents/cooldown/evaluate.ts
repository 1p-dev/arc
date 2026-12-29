import type { PlayerOneConfig } from "../../config/config.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isProfileInUsageCooldown, markProfileUsageCooldown } from "../auth-profiles/usage.js";
import { emitCooldownEvent } from "./events.js";
import { genericStrategy } from "./strategies/generic.js";
import {
  usageMeterStrategy,
  usageSnapshotServingModelGroups,
  usageSnapshotShowsAvailableCapacity,
} from "./strategies/usage-meter.js";
import type { CooldownDecision, RateLimitEvent, UsageProvider } from "./types.js";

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
 *    the generic burst path. Recovery follows either the recorded deadline or
 *    a later live usage summary proving that capacity returned early.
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
  /**
   * A limit the provider stated in the failure itself, such as a harness's
   * "You've hit your session limit · resets 4:50pm". Used in place of the
   * burst count when no meter can be read; a meter that can be read still
   * decides.
   */
  stated?: CooldownDecision;
  /** Only the meter may rest the account: the limit met was one model's, so it says nothing of the others. */
  meterOnly?: true;
  agentDir?: string;
  cfg?: PlayerOneConfig;
}

/** A reading as the provider gave it now: not kept from before a refresh that is due or failed. */
function isCurrentReading(snapshot: ProviderUsageSnapshot | null): boolean {
  return snapshot !== null && snapshot.stale !== true && !snapshot.refreshIssue && !snapshot.error;
}

async function coolGeneric(input: ProviderCooldownInput): Promise<boolean> {
  if (input.meterOnly) {
    return false;
  }
  const { provider, profileId, store, now, agentDir } = input;
  const decision =
    input.stated ??
    genericStrategy.evaluate({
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
    now,
    recordFailureAt: true,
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
    // An older reading can still show a limit that has since ended, and here no refusal of the whole account backs it.
    if (input.meterOnly && !isCurrentReading(snapshot)) {
      return false;
    }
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
        now,
        recordFailureAt: true,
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
    if (usageSnapshotShowsAvailableCapacity(snapshot, now)) {
      return false;
    }
    // A spent model group (Antigravity's "Claude and GPT models") with another group still serving, on a fresh clean
    // reading, is that group's limit, not the account's: the serving group's models keep routing. What keeps the
    // spent group off is the model hold a router refusal writes (`account_model_cooldown`) and, otherwise, the
    // failure path's short transient backoff, which a later reading showing the group serving may clear; the provider
    // refuses again then, so no quota is spent. Falling through to the burst path here benched the whole account.
    if (usageSnapshotServingModelGroups(snapshot, now)) {
      return false;
    }
    // Unreadable meter (null / empty / no bounded window) -> generic burst path.
    return coolGeneric(input);
  }

  return coolGeneric(input);
}
