import type { UsageSummary } from "../../infra/provider-usage.types.js";
import { loadAuthProfileStoreForRuntime } from "../auth-profiles/store.js";
import { clearProfileUsageCooldown } from "../auth-profiles/usage.js";
import { emitCooldownEvent } from "./events.js";
import { usageSnapshotShowsAvailableCapacity } from "./strategies/usage-meter.js";

/**
 * Clear active per-account usage cooldowns when a newer authoritative meter
 * read proves that capacity is available again. Providers can reset a limit
 * before the originally reported reset time, so the persisted deadline cannot
 * be the only recovery signal.
 *
 * A successful account reading older than the account's latest failure cannot
 * clear anything. It may be cached pre-failure data racing a newly-written
 * cooldown. Empty, errored, stale-after-failure, unbounded, and provider-only
 * snapshots are likewise inconclusive.
 */
export async function reconcileProviderUsageCooldowns(
  summary: UsageSummary,
  now: number = Date.now(),
): Promise<string[]> {
  const recovered = summary.providers.filter(
    (snapshot) =>
      snapshot.profileId &&
      !snapshot.error &&
      !snapshot.refreshIssue &&
      usageSnapshotShowsAvailableCapacity(snapshot, now),
  );
  if (recovered.length === 0) {
    return [];
  }

  const store = loadAuthProfileStoreForRuntime();
  const cleared: string[] = [];
  const seen = new Set<string>();
  for (const snapshot of recovered) {
    const profileId = snapshot.profileId;
    if (!profileId || seen.has(profileId)) {
      continue;
    }
    seen.add(profileId);

    const stats = store.usageStats?.[profileId];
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
