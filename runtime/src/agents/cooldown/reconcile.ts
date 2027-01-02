import type { UsageSummary } from "../../infra/provider-usage.types.js";
import { syncUsageSummaryPaidExtra } from "../auth-profiles/paid-extra.js";
import { loadAuthProfileStoreForRuntime } from "../auth-profiles/store.js";
import type { ProfileUsageStats } from "../auth-profiles/types.js";
import {
  clearProfileUsageAndRateLimitCooldowns,
  hasActiveUsageOrRateLimitCooldown,
  markProfileUsageCooldown,
} from "../auth-profiles/usage.js";
import { emitCooldownEvent } from "./events.js";
import {
  modelGroupOf,
  usageMeterStrategy,
  usageSnapshotServingModelGroups,
  usageSnapshotShowsAvailableCapacity,
} from "./strategies/usage-meter.js";

/**
 * Synchronize per-account usage cooldowns from authoritative meter reads. A
 * bounded window at 100% sets or extends the cooldown to its reset time; a
 * newer reading with capacity clears active usage/rate-limit cooldown layers
 * (usage cooldown, transient rate-limit backoff, and per-model cooldowns) early.
 * On a multi-group meter (Antigravity), a group that serves is that reading:
 * it clears the account's layers and the holds on that group's models while
 * another group stays spent.
 *
 * Also persists `metadata.paidExtra` for authoritative subscription reads (D-1204).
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
  options?: { onlyIfStats?: (profileId: string, existing: ProfileUsageStats) => boolean },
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
        usageSnapshotShowsAvailableCapacity(snapshot, now) ||
        usageSnapshotServingModelGroups(snapshot, now) !== null),
  );
  const hasPaidExtraSnapshots = summary.providers.some(
    (snapshot) =>
      snapshot.profileId &&
      !snapshot.error &&
      !snapshot.refreshIssue &&
      snapshot.stale !== true &&
      snapshot.extraUsage !== undefined &&
      typeof snapshot.extraUsage.enabled === "boolean",
  );
  if (authoritative.length === 0 && !hasPaidExtraSnapshots) {
    return [];
  }

  const store = loadAuthProfileStoreForRuntime();
  if (hasPaidExtraSnapshots) {
    // Best-effort D-1204 persistence: never block cooldown reconciliation on a
    // store-lock issue (or when unit tests stub auth-profiles/store.js).
    await syncUsageSummaryPaidExtra(summary, { store }).catch(() => {});
  }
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
      if (typeof existingUntil !== "number" || !Number.isFinite(existingUntil) || existingUntil < decision.until) {
        await markProfileUsageCooldown({
          store,
          profileId,
          until: decision.until,
          reason: decision.reason,
          now,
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
    // A multi-group meter with a group still serving proves the account usable for that group's models, though another
    // group stays spent: the account's own layers end, and so do the holds on models of a serving group. Holds on
    // models of a spent group, or of no group the labels name, keep their own deadlines.
    const fullCapacity = usageSnapshotShowsAvailableCapacity(snapshot, now);
    const servingGroups = fullCapacity ? null : usageSnapshotServingModelGroups(snapshot, now);
    if (!fullCapacity && !servingGroups) {
      continue;
    }

    if (!hasActiveUsageOrRateLimitCooldown(stats, now)) {
      continue;
    }
    const lastFailureAt = stats?.lastFailureAt;
    const lastSuccessfulObservation = snapshot.lastSuccessAt ?? snapshot.observedAt ?? summary.updatedAt;
    if (
      typeof lastFailureAt === "number" &&
      Number.isFinite(lastFailureAt) &&
      (!Number.isFinite(lastSuccessfulObservation) || lastSuccessfulObservation <= lastFailureAt)
    ) {
      continue;
    }

    // Only clear per-model holds when the snapshot shows no blocked/full supplemental
    // or group-scoped window; an account-level reading must never wipe a still-blocked
    // supplemental model hold. A cpa-key-billing meter measures only the key's own
    // plan/trial balance, never upstream shared-router model holds.
    const isKeyBilling = snapshot.usageKind === "cpa-key-billing";
    const hasBlockedScopedWindow = snapshot.windows.some(
      (window) => window.accountWide === false && (window.usedPercent >= 100 || window.blocked === true),
    );
    const groups = servingGroups ? [...servingGroups.serving, ...servingGroups.spent] : [];
    const servingModel = (modelId: string): boolean => {
      const group = modelGroupOf(groups, modelId);
      return group !== undefined && servingGroups?.serving.includes(group) === true;
    };
    const onlyIfStats = options?.onlyIfStats;
    const didClear = await clearProfileUsageAndRateLimitCooldowns({
      store,
      profileId,
      now,
      observedAt: lastSuccessfulObservation,
      clearModelCooldowns: isKeyBilling ? false : servingGroups ? servingModel : !hasBlockedScopedWindow,
      ...(onlyIfStats ? { onlyIfStats: (existing) => onlyIfStats(profileId, existing) } : {}),
    });
    if (didClear === false) {
      continue;
    }
    emitCooldownEvent({
      type: "cleared",
      profileId,
      provider: store.profiles[profileId]?.provider ?? snapshot.provider,
    });
    cleared.push(profileId);
  }
  return cleared;
}
