import type { UsageSummary } from "../../infra/provider-usage.types.js";
import { loadAuthProfileStoreForRuntime } from "../auth-profiles/store.js";
import { clearProfileUsageCooldown, markProfileUsageCooldown } from "../auth-profiles/usage.js";
import { emitCooldownEvent } from "./events.js";
import {
  usageMeterStrategy,
  usageSnapshotShowsAvailableCapacity,
} from "./strategies/usage-meter.js";

/**
 * Synchronize per-account usage cooldowns from authoritative meter reads. A
 * bounded window at 100% sets or extends the cooldown to its reset time; a
 * newer reading with capacity clears an active cooldown early.
 *
 * A successful account reading older than the account's latest failure cannot
 * clear anything. It may be cached pre-failure data racing a newly-written
 * cooldown. Empty, errored, stale-after-failure, unbounded, and provider-only
 * snapshots are likewise inconclusive. Stale projections can neither set nor
 * clear state.
 */
export async function reconcileProviderUsageCooldowns(
  summary: UsageSummary,
  now: number = Date.now(),
): Promise<string[]> {
  const authoritative = summary.providers.filter(
    (snapshot) =>
      snapshot.profileId &&
      !snapshot.error &&
      !snapshot.refreshIssue &&
      snapshot.stale !== true &&
      (usageMeterStrategy.evaluate({
        providerId: snapshot.provider,
        providerType: snapshot.provider,
        now,
        usage: snapshot,
      }) !== null ||
        usageSnapshotShowsAvailableCapacity(snapshot, now)),
  );
  if (authoritative.length === 0) {
    return [];
  }

  const store = loadAuthProfileStoreForRuntime();
  const cleared: string[] = [];
  const seen = new Set<string>();
  for (const snapshot of authoritative) {
    const profileId = snapshot.profileId;
    if (!profileId || seen.has(profileId) || !store.profiles[profileId]) {
      continue;
    }
    seen.add(profileId);

    const stats = store.usageStats?.[profileId];
    const decision = usageMeterStrategy.evaluate({
      providerId: snapshot.provider,
      providerType: snapshot.provider,
      now,
      usage: snapshot,
    });
    if (decision) {
      const existingUntil = stats?.usageCooldownUntil;
      if (
        typeof existingUntil !== "number" ||
        !Number.isFinite(existingUntil) ||
        existingUntil < decision.until
      ) {
        await markProfileUsageCooldown({
          store,
          profileId,
          until: decision.until,
          reason: decision.reason,
        });
        emitCooldownEvent({
          type: "set",
          profileId,
          provider: snapshot.provider,
          until: decision.until,
          reason: decision.reason,
        });
      }
      continue;
    }
    if (!usageSnapshotShowsAvailableCapacity(snapshot, now)) {
      continue;
    }

    const until = stats?.usageCooldownUntil;
    if (typeof until !== "number" || !Number.isFinite(until) || until <= now) {
      continue;
    }
    const lastFailureAt = stats?.lastFailureAt;
    const lastSuccessfulObservation =
      snapshot.lastSuccessAt ?? snapshot.observedAt ?? summary.updatedAt;
    if (
      typeof lastFailureAt === "number" &&
      Number.isFinite(lastFailureAt) &&
      (!Number.isFinite(lastSuccessfulObservation) || lastSuccessfulObservation < lastFailureAt)
    ) {
      continue;
    }

    await clearProfileUsageCooldown({ store, profileId });
    emitCooldownEvent({
      type: "cleared",
      profileId,
      provider: store.profiles[profileId]?.provider ?? snapshot.provider,
    });
    cleared.push(profileId);
  }
  return cleared;
}
