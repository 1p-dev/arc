import {
  hasTerminalOAuthRefreshEvidence,
  isAccountUsable,
  isAuthCooldownBypassedProvider,
  isUsageCooldownActive,
  resolveAccountAvailability,
  resolveUnusableUntil,
} from "../../canon/availability.js";
import type { OpenClawConfig } from "../../config/config.js";
import { normalizeProviderId } from "../model-selection.js";
import { authProfileDisplayName, readStoredAccounts } from "./accounts.js";
import { logAuthProfileFailureStateChange } from "./state-observation.js";
import { updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileFailureReason, AuthProfileStore, ProfileUsageStats } from "./types.js";

const authProfileUsageDeps = {
  updateAuthProfileStoreWithLock,
};

export const __testing = {
  setDepsForTest(
    overrides: Partial<{
      updateAuthProfileStoreWithLock: typeof updateAuthProfileStoreWithLock;
    }> | null,
  ) {
    authProfileUsageDeps.updateAuthProfileStoreWithLock =
      overrides?.updateAuthProfileStoreWithLock ?? updateAuthProfileStoreWithLock;
  },
};

const FAILURE_REASON_PRIORITY: AuthProfileFailureReason[] = [
  "auth_permanent",
  "auth",
  "billing",
  "format",
  "model_not_found",
  "overloaded",
  "timeout",
  "rate_limit",
  "unknown",
];
const FAILURE_REASON_SET = new Set<AuthProfileFailureReason>(FAILURE_REASON_PRIORITY);
const FAILURE_REASON_ORDER = new Map<AuthProfileFailureReason, number>(
  FAILURE_REASON_PRIORITY.map((reason, index) => [reason, index]),
);

// Canon: the bypass vocabulary is owned by canon/availability.ts.
function isAuthCooldownBypassedForProvider(provider: string | undefined): boolean {
  return isAuthCooldownBypassedProvider(provider);
}

// Canon availability: the derivation is owned by canon/availability.ts
// (including the #483 transient-refresh window and the #480 terminal
// exclusion rationale, which moved there with the data). This wrapper keeps
// the historical name and signature for existing consumers.
export function resolveProfileUnusableUntil(
  stats: Pick<
    ProfileUsageStats,
    "cooldownUntil" | "disabledUntil" | "usageCooldownUntil" | "oauthRefreshFailure"
  >,
): number | null {
  return resolveUnusableUntil(stats);
}

/**
 * Check if a profile is currently in cooldown (due to rate limits, overload, or other transient failures).
 */
export function isProfileInCooldown(
  store: AuthProfileStore,
  profileId: string,
  now?: number,
): boolean {
  // Canon availability: one verdict answers usability — operator disable
  // outranks all, deliberate usage cooldowns apply even to bypass providers
  // (operator decision B), the aggregator bypass hides only failure windows,
  // and the #483 transient-refresh window counts. The verdict is a pure
  // derivation; this wrapper keeps the historical name for its ~10 callers.
  //
  // `profileId` is not decoration: it is the only argument that lets the canon
  // class-P injection seam answer for THIS account (#519). Omitting it left
  // account-level predicate faults reaching the reporting surface, which does
  // pass it, while every enforcement consumer of this predicate -- the
  // select.ts candidate filter, the fallback engine's all-cooled displacement,
  // the runner's exhaustion check -- silently saw a healthy account.
  return !isAccountUsable(
    resolveAccountAvailability({
      stats: store.usageStats?.[profileId],
      provider: store.profiles[profileId]?.provider,
      profileId,
      operatorDisable: store.operatorDisabled?.[profileId],
      now: now ?? Date.now(),
    }),
  );
}

function isActiveUnusableWindow(until: number | undefined, now: number): boolean {
  return typeof until === "number" && Number.isFinite(until) && until > 0 && now < until;
}

/**
 * True when a DELIBERATE usage cooldown (meter at 100% / genuine rate-limit
 * burst) is active for the account -- looking ONLY at `usageCooldownUntil`, not
 * the transient failover backoff in `cooldownUntil`.
 *
 * The cooldown coordinator pre-checks with THIS, not `isProfileInCooldown`,
 * because `markAuthProfileFailure` sets a short transient `cooldownUntil` on the
 * SAME rate-limit just before the coordinator runs; pre-checking the full
 * `isProfileInCooldown` would always short-circuit and the usage/burst cooldown
 * would never be written. This asks the narrower question the coordinator means:
 * "has a usage cooldown already been set for this account?"
 */
export function isProfileInUsageCooldown(
  store: AuthProfileStore,
  profileId: string,
  now?: number,
): boolean {
  // Deliberately the NARROW canon check, not the verdict: an operator disable
  // outranks the usage arm in the verdict and would mask the coordinator's
  // "has a usage cooldown already been written" pre-check.
  return isUsageCooldownActive(store.usageStats?.[profileId], now ?? Date.now());
}

/**
 * Infer the most likely reason all candidate profiles are currently unavailable.
 *
 * We prefer explicit active `disabledReason` values (for example billing/auth)
 * over generic cooldown buckets, then fall back to failure-count signals.
 */
export function resolveProfilesUnavailableReason(params: {
  store: AuthProfileStore;
  profileIds: string[];
  now?: number;
}): AuthProfileFailureReason | null {
  const now = params.now ?? Date.now();
  const scores = new Map<AuthProfileFailureReason, number>();
  const addScore = (reason: AuthProfileFailureReason, value: number) => {
    if (!FAILURE_REASON_SET.has(reason) || value <= 0 || !Number.isFinite(value)) {
      return;
    }
    scores.set(reason, (scores.get(reason) ?? 0) + value);
  };

  for (const profileId of params.profileIds) {
    const stats = params.store.usageStats?.[profileId];
    if (!stats) {
      continue;
    }

    const disabledActive = isActiveUnusableWindow(stats.disabledUntil, now);
    if (disabledActive && stats.disabledReason && FAILURE_REASON_SET.has(stats.disabledReason)) {
      // Disabled reasons are explicit and high-signal; weight heavily.
      addScore(stats.disabledReason, 1_000);
      continue;
    }
    // Ruling 27: standing terminal refresh evidence is the auth_permanent
    // disable with no window -- it carries no disabledUntil, so score it here.
    if (hasTerminalOAuthRefreshEvidence(stats.oauthRefreshFailure)) {
      addScore("auth_permanent", 1_000);
      continue;
    }

    if (isActiveUnusableWindow(stats.usageCooldownUntil, now)) {
      // A deliberate usage cooldown (meter window at 100% or a genuine
      // rate-limit burst) is an explicit rate-limit verdict; weight it like a
      // disabled reason. Without this, a purely usage-cooled account (only
      // `usageCooldownUntil` set, e.g. a subscription's 5h/weekly limit) scored
      // nothing and the whole provider degraded to "unknown" -- presented as
      // "request failed" instead of "usage limit reached".
      addScore("rate_limit", 1_000);
      continue;
    }

    const cooldownActive = isActiveUnusableWindow(stats.cooldownUntil, now);
    if (!cooldownActive) {
      continue;
    }

    let recordedReason = false;
    for (const [rawReason, rawCount] of Object.entries(stats.failureCounts ?? {})) {
      const reason = rawReason as AuthProfileFailureReason;
      const count = typeof rawCount === "number" ? rawCount : 0;
      if (!FAILURE_REASON_SET.has(reason) || count <= 0) {
        continue;
      }
      addScore(reason, count);
      recordedReason = true;
    }
    if (!recordedReason) {
      // No failure counts recorded for this cooldown window. Previously this
      // defaulted to "rate_limit", which caused false "rate limit reached"
      // warnings when the actual reason was unknown (e.g. transient network
      // blip or server error without a classified failure count).
      addScore("unknown", 1);
    }
  }

  if (scores.size === 0) {
    // Nothing recorded a cause, yet every candidate is unusable by the canon
    // verdict (switched off by the operator, or cooling with no history): say
    // so, instead of degrading to "unknown" (operator's mai card, 2026-08-21,
    // WHY "failed" with no cause). Any usable candidate means this is not the
    // all-unusable case and the caller keeps its own answer.
    const everyCandidateUnusable =
      params.profileIds.length > 0 &&
      params.profileIds.every(
        (profileId) =>
          !isAccountUsable(
            resolveAccountAvailability({
              stats: params.store.usageStats?.[profileId],
              provider: params.store.profiles[profileId]?.provider,
              // Same reason as isProfileInCooldown (#519): without it the
              // class-P seam cannot answer, and a drill that empties the
              // candidate set would be attributed to "unknown" instead.
              profileId,
              operatorDisable: params.store.operatorDisabled?.[profileId],
              now,
            }),
          ),
      );
    return everyCandidateUnusable ? "no_usable_account" : null;
  }

  let best: AuthProfileFailureReason | null = null;
  let bestScore = -1;
  let bestPriority = Number.MAX_SAFE_INTEGER;
  for (const reason of FAILURE_REASON_PRIORITY) {
    const score = scores.get(reason);
    if (typeof score !== "number") {
      continue;
    }
    const priority = FAILURE_REASON_ORDER.get(reason) ?? Number.MAX_SAFE_INTEGER;
    if (score > bestScore || (score === bestScore && priority < bestPriority)) {
      best = reason;
      bestScore = score;
      bestPriority = priority;
    }
  }
  return best;
}

export type ActiveUsageCooldown = {
  profileId: string;
  /** Operator display name, else the signed-in email, else the profile slot name. */
  accountLabel: string;
  until: number;
  /** Machine reason as written by the cooldown coordinator, e.g. "5h-limit". */
  reason?: string;
};

/**
 * The active DELIBERATE usage cooldowns (`usageCooldownUntil`) among the given
 * profiles, soonest reset first, each labeled with the most user-recognizable
 * name we hold for the account. Powers user-facing "who is limited and until
 * when" copy -- transient failover `cooldownUntil` windows are ignored.
 */
export function listActiveUsageCooldowns(
  store: AuthProfileStore,
  profileIds: string[],
  now?: number,
): ActiveUsageCooldown[] {
  const ts = now ?? Date.now();
  const accounts = readStoredAccounts(store);
  const rows: ActiveUsageCooldown[] = [];
  for (const profileId of profileIds) {
    const stats = store.usageStats?.[profileId];
    if (!stats || !isActiveUnusableWindow(stats.usageCooldownUntil, ts)) {
      continue;
    }
    const slotName = profileId.split(":").slice(1).join(":");
    const accountLabel =
      authProfileDisplayName(store.profiles[profileId]) ??
      accounts[profileId]?.email ??
      (slotName || profileId);
    rows.push({
      profileId,
      accountLabel,
      until: stats.usageCooldownUntil as number,
      reason: stats.usageCooldownReason,
    });
  }
  rows.sort((a, b) => a.until - b.until);
  return rows;
}

const USAGE_COOLDOWN_REASON_LABELS: Record<string, string> = {
  "5h-limit": "5-hour usage limit",
  "weekly-limit": "weekly usage limit",
  meter: "usage limit",
  "rate-limit-burst": "rate limit",
};

function usageCooldownReasonLabel(reason: string | undefined): string {
  return (reason && USAGE_COOLDOWN_REASON_LABELS[reason]) || "usage limit";
}

function formatApproxDelay(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) {
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 36) {
    return `${hours} hour${hours === 1 ? "" : "s"}`;
  }
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

/**
 * One user-facing sentence naming WHO is usage-limited and WHEN it resets,
 * e.g. `Your Claude account (<signed-in email>) hit its 5-hour usage limit;
 * it is usable again in about 25 minutes (09:55 UTC).` -- instead of an opaque
 * "provider is not available". Relative time first because the gateway clock's
 * timezone is not the user's; the absolute time is pinned as UTC. Returns null
 * when nothing is usage-cooled (callers fall back to their generic copy).
 */
export function formatUsageCooldownMessage(params: {
  /** Display label for the provider, e.g. "Claude" (pass providerDisplayName). */
  providerLabel: string;
  cooldowns: ActiveUsageCooldown[];
  now?: number;
}): string | null {
  const { providerLabel, cooldowns } = params;
  if (cooldowns.length === 0) {
    return null;
  }
  const now = params.now ?? Date.now();
  const soonest = cooldowns[0];
  const resetClock = `${new Date(soonest.until).toISOString().slice(11, 16)} UTC`;
  const resetPhrase = `usable again in about ${formatApproxDelay(soonest.until - now)} (${resetClock})`;
  if (cooldowns.length === 1) {
    return `Your ${providerLabel} account (${soonest.accountLabel}) hit its ${usageCooldownReasonLabel(
      soonest.reason,
    )}; it is ${resetPhrase}.`;
  }
  const labels = cooldowns.map((c) => c.accountLabel).join(", ");
  return `All ${cooldowns.length} ${providerLabel} accounts (${labels}) hit their usage limits; the first is ${resetPhrase}.`;
}

/**
 * Return the soonest `unusableUntil` timestamp (ms epoch) among the given
 * profiles, or `null` when no profile has a recorded cooldown. Note: the
 * returned timestamp may be in the past if the cooldown has already expired.
 */
export function getSoonestCooldownExpiry(
  store: AuthProfileStore,
  profileIds: string[],
): number | null {
  let soonest: number | null = null;
  for (const id of profileIds) {
    const stats = store.usageStats?.[id];
    if (!stats) {
      continue;
    }
    const until = resolveProfileUnusableUntil(stats);
    if (typeof until !== "number" || !Number.isFinite(until) || until <= 0) {
      continue;
    }
    if (soonest === null || until < soonest) {
      soonest = until;
    }
  }
  return soonest;
}

/**
 * Clear expired cooldowns from all profiles in the store.
 *
 * When `cooldownUntil` or `disabledUntil` has passed, the corresponding fields
 * are removed and error counters are reset so the profile gets a fresh start
 * (circuit-breaker half-open → closed). Without this, a stale `errorCount`
 * causes the *next* transient failure to immediately escalate to a much longer
 * cooldown — the root cause of profiles appearing "stuck" after rate limits.
 *
 * `cooldownUntil` and `disabledUntil` are handled independently: if a profile
 * has both and only one has expired, only that field is cleared.
 *
 * Mutates the in-memory store; disk persistence happens lazily on the next
 * store write (e.g. `markAuthProfileUsed` / `markAuthProfileFailure`), which
 * matches the existing save pattern throughout the auth-profiles module.
 *
 * @returns `true` if any profile was modified.
 */
export function clearExpiredCooldowns(store: AuthProfileStore, now?: number): boolean {
  const usageStats = store.usageStats;
  if (!usageStats) {
    return false;
  }

  const ts = now ?? Date.now();
  let mutated = false;

  for (const [profileId, stats] of Object.entries(usageStats)) {
    if (!stats) {
      continue;
    }

    let profileMutated = false;
    const cooldownExpired =
      typeof stats.cooldownUntil === "number" &&
      Number.isFinite(stats.cooldownUntil) &&
      stats.cooldownUntil > 0 &&
      ts >= stats.cooldownUntil;
    const disabledExpired =
      typeof stats.disabledUntil === "number" &&
      Number.isFinite(stats.disabledUntil) &&
      stats.disabledUntil > 0 &&
      ts >= stats.disabledUntil;
    const usageCooldownExpired =
      typeof stats.usageCooldownUntil === "number" &&
      Number.isFinite(stats.usageCooldownUntil) &&
      stats.usageCooldownUntil > 0 &&
      ts >= stats.usageCooldownUntil;

    if (cooldownExpired) {
      stats.cooldownUntil = undefined;
      profileMutated = true;
    }
    if (disabledExpired) {
      stats.disabledUntil = undefined;
      stats.disabledReason = undefined;
      profileMutated = true;
    }
    if (usageCooldownExpired) {
      stats.usageCooldownUntil = undefined;
      stats.usageCooldownReason = undefined;
      profileMutated = true;
    }

    // Reset error counters when ALL cooldowns have expired so the profile gets
    // a fair retry window. Preserves lastFailureAt for the failureWindowMs
    // decay check in computeNextProfileUsageStats. Compared against now
    // because a lingering oauthRefreshFailure record keeps its (possibly
    // past) retryAt until the next refresh attempt replaces it.
    const stillUnusableUntil = resolveProfileUnusableUntil(stats);
    if (profileMutated && (stillUnusableUntil === null || ts >= stillUnusableUntil)) {
      stats.errorCount = 0;
      stats.failureCounts = undefined;
    }

    if (profileMutated) {
      usageStats[profileId] = stats;
      mutated = true;
    }
  }

  return mutated;
}

/**
 * Mark a profile as successfully used. Resets error count and updates lastUsed.
 * Uses store lock to avoid overwriting concurrent usage updates.
 */
export async function markAuthProfileUsed(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
}): Promise<void> {
  const { store, profileId, agentDir } = params;
  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      if (!freshStore.profiles[profileId]) {
        return false;
      }
      updateUsageStatsEntry(freshStore, profileId, (existing) =>
        resetUsageStats(existing, { lastUsed: Date.now() }),
      );
      return true;
    },
  });
  if (updated) {
    store.usageStats = updated.usageStats;
    return;
  }
  if (!store.profiles[profileId]) {
    return;
  }

  updateUsageStatsEntry(store, profileId, (existing) =>
    resetUsageStats(existing, { lastUsed: Date.now() }),
  );
  // Keep the caller's local view useful, but never write this stale snapshot
  // after lock acquisition failed: it may contain a pre-rotation credential.
}

export function calculateAuthProfileCooldownMs(errorCount: number): number {
  const normalized = Math.max(1, errorCount);
  return Math.min(
    60 * 60 * 1000, // 1 hour max
    60 * 1000 * 5 ** Math.min(normalized - 1, 3),
  );
}

type ResolvedAuthCooldownConfig = {
  billingBackoffMs: number;
  billingMaxMs: number;
  failureWindowMs: number;
};

function resolveAuthCooldownConfig(params: {
  cfg?: OpenClawConfig;
  providerId: string;
}): ResolvedAuthCooldownConfig {
  const defaults = {
    billingBackoffHours: 5,
    billingMaxHours: 24,
    failureWindowHours: 24,
  } as const;

  const resolveHours = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;

  const cooldowns = params.cfg?.auth?.cooldowns;
  const billingOverride = (() => {
    const map = cooldowns?.billingBackoffHoursByProvider;
    if (!map) {
      return undefined;
    }
    for (const [key, value] of Object.entries(map)) {
      if (normalizeProviderId(key) === params.providerId) {
        return value;
      }
    }
    return undefined;
  })();

  const billingBackoffHours = resolveHours(
    billingOverride ?? cooldowns?.billingBackoffHours,
    defaults.billingBackoffHours,
  );
  const billingMaxHours = resolveHours(cooldowns?.billingMaxHours, defaults.billingMaxHours);
  const failureWindowHours = resolveHours(
    cooldowns?.failureWindowHours,
    defaults.failureWindowHours,
  );

  return {
    billingBackoffMs: billingBackoffHours * 60 * 60 * 1000,
    billingMaxMs: billingMaxHours * 60 * 60 * 1000,
    failureWindowMs: failureWindowHours * 60 * 60 * 1000,
  };
}

function calculateAuthProfileBillingDisableMsWithConfig(params: {
  errorCount: number;
  baseMs: number;
  maxMs: number;
}): number {
  const normalized = Math.max(1, params.errorCount);
  const baseMs = Math.max(60_000, params.baseMs);
  const maxMs = Math.max(baseMs, params.maxMs);
  const exponent = Math.min(normalized - 1, 10);
  const raw = baseMs * 2 ** exponent;
  return Math.min(maxMs, raw);
}

// Display rule, not a fourth availability authority: composed entirely of
// canon primitives (the bypass vocabulary and the unusable-horizon
// derivation) with one display-only choice — aggregators hide their
// transient failure windows but surface deliberate usage cooldowns.
export function resolveProfileUnusableUntilForDisplay(
  store: AuthProfileStore,
  profileId: string,
): number | null {
  const stats = store.usageStats?.[profileId];
  if (isAuthCooldownBypassedForProvider(store.profiles[profileId]?.provider)) {
    // Transient backoff is hidden for aggregators, but a deliberate usage
    // cooldown still applies to them and should be surfaced.
    const usageUntil = stats?.usageCooldownUntil;
    return typeof usageUntil === "number" && Number.isFinite(usageUntil) && usageUntil > 0
      ? usageUntil
      : null;
  }
  if (!stats) {
    return null;
  }
  return resolveProfileUnusableUntil(stats);
}

function resetUsageStats(
  existing: ProfileUsageStats | undefined,
  overrides?: Partial<ProfileUsageStats>,
): ProfileUsageStats {
  // NOTE: this does NOT clear `usageCooldownUntil`/`usageCooldownReason`. The
  // deliberate usage cooldown (meter at 100% / genuine burst) is owned by the
  // cooldown subsystem and lifts only on its own expiry (clearExpiredCooldowns)
  // or an explicit clear (clearProfileUsageCooldown / the override below). It
  // must survive routine use-marking: markAuthProfileUsed fires at run-end for
  // the run's profile -- on a single-account/pinned run that is the SAME account
  // that just rate-limited, so resetting it here would wipe the cooldown the
  // moment it was set. Callers that genuinely want it gone pass the override.
  return {
    ...existing,
    errorCount: 0,
    cooldownUntil: undefined,
    disabledUntil: undefined,
    disabledReason: undefined,
    failureCounts: undefined,
    ...overrides,
  };
}

function updateUsageStatsEntry(
  store: AuthProfileStore,
  profileId: string,
  updater: (existing: ProfileUsageStats | undefined) => ProfileUsageStats,
): void {
  store.usageStats = store.usageStats ?? {};
  store.usageStats[profileId] = updater(store.usageStats[profileId]);
}

function keepActiveWindowOrRecompute(params: {
  existingUntil: number | undefined;
  now: number;
  recomputedUntil: number;
}): number {
  const { existingUntil, now, recomputedUntil } = params;
  const hasActiveWindow =
    typeof existingUntil === "number" && Number.isFinite(existingUntil) && existingUntil > now;
  return hasActiveWindow ? existingUntil : recomputedUntil;
}

function computeNextProfileUsageStats(params: {
  existing: ProfileUsageStats;
  now: number;
  reason: AuthProfileFailureReason;
  cfgResolved: ResolvedAuthCooldownConfig;
}): ProfileUsageStats {
  const windowMs = params.cfgResolved.failureWindowMs;
  const windowExpired =
    typeof params.existing.lastFailureAt === "number" &&
    params.existing.lastFailureAt > 0 &&
    params.now - params.existing.lastFailureAt > windowMs;

  // If the previous cooldown has already expired, reset error counters so the
  // profile gets a fresh backoff window. clearExpiredCooldowns() does this
  // in-memory during profile ordering, but the on-disk state may still carry
  // the old counters when the lock-based updater reads a fresh store. Without
  // this check, stale error counts from an expired cooldown cause the next
  // failure to escalate to a much longer cooldown (e.g. 1 min → 25 min).
  const unusableUntil = resolveProfileUnusableUntil(params.existing);
  const previousCooldownExpired = typeof unusableUntil === "number" && params.now >= unusableUntil;

  const shouldResetCounters = windowExpired || previousCooldownExpired;
  const baseErrorCount = shouldResetCounters ? 0 : (params.existing.errorCount ?? 0);
  const nextErrorCount = baseErrorCount + 1;
  const failureCounts = shouldResetCounters ? {} : { ...params.existing.failureCounts };
  failureCounts[params.reason] = (failureCounts[params.reason] ?? 0) + 1;

  const updatedStats: ProfileUsageStats = {
    ...params.existing,
    errorCount: nextErrorCount,
    failureCounts,
    lastFailureAt: params.now,
  };

  if (params.reason === "billing" || params.reason === "auth_permanent") {
    const billingCount = failureCounts[params.reason] ?? 1;
    const backoffMs = calculateAuthProfileBillingDisableMsWithConfig({
      errorCount: billingCount,
      baseMs: params.cfgResolved.billingBackoffMs,
      maxMs: params.cfgResolved.billingMaxMs,
    });
    // Keep active disable windows immutable so retries within the window cannot
    // extend recovery time indefinitely.
    updatedStats.disabledUntil = keepActiveWindowOrRecompute({
      existingUntil: params.existing.disabledUntil,
      now: params.now,
      recomputedUntil: params.now + backoffMs,
    });
    updatedStats.disabledReason = params.reason;
  } else {
    const backoffMs = calculateAuthProfileCooldownMs(nextErrorCount);
    // Keep active cooldown windows immutable so retries within the window
    // cannot push recovery further out.
    updatedStats.cooldownUntil = keepActiveWindowOrRecompute({
      existingUntil: params.existing.cooldownUntil,
      now: params.now,
      recomputedUntil: params.now + backoffMs,
    });
  }

  return updatedStats;
}

/**
 * Mark a profile as failed for a specific reason. Billing and permanent-auth
 * failures are treated as "disabled" (longer backoff) vs the regular cooldown
 * window.
 */
export async function markAuthProfileFailure(params: {
  store: AuthProfileStore;
  profileId: string;
  reason: AuthProfileFailureReason;
  cfg?: OpenClawConfig;
  agentDir?: string;
  runId?: string;
}): Promise<void> {
  const { store, profileId, reason, agentDir, cfg, runId } = params;
  const profile = store.profiles[profileId];
  if (!profile || isAuthCooldownBypassedForProvider(profile.provider)) {
    return;
  }
  let nextStats: ProfileUsageStats | undefined;
  let previousStats: ProfileUsageStats | undefined;
  let updateTime = 0;
  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      const profile = freshStore.profiles[profileId];
      if (!profile || isAuthCooldownBypassedForProvider(profile.provider)) {
        return false;
      }
      const now = Date.now();
      const providerKey = normalizeProviderId(profile.provider);
      const cfgResolved = resolveAuthCooldownConfig({
        cfg,
        providerId: providerKey,
      });

      previousStats = freshStore.usageStats?.[profileId];
      updateTime = now;
      const computed = computeNextProfileUsageStats({
        existing: previousStats ?? {},
        now,
        reason,
        cfgResolved,
      });
      nextStats = computed;
      updateUsageStatsEntry(freshStore, profileId, () => computed);
      return true;
    },
  });
  if (updated) {
    store.usageStats = updated.usageStats;
    if (nextStats) {
      logAuthProfileFailureStateChange({
        runId,
        profileId,
        provider: profile.provider,
        reason,
        previous: previousStats,
        next: nextStats,
        now: updateTime,
      });
    }
    return;
  }
  if (!store.profiles[profileId]) {
    return;
  }

  const now = Date.now();
  const providerKey = normalizeProviderId(store.profiles[profileId]?.provider ?? "");
  const cfgResolved = resolveAuthCooldownConfig({
    cfg,
    providerId: providerKey,
  });

  previousStats = store.usageStats?.[profileId];
  const computed = computeNextProfileUsageStats({
    existing: previousStats ?? {},
    now,
    reason,
    cfgResolved,
  });
  nextStats = computed;
  updateUsageStatsEntry(store, profileId, () => computed);
  logAuthProfileFailureStateChange({
    runId,
    profileId,
    provider: store.profiles[profileId]?.provider ?? profile.provider,
    reason,
    previous: previousStats,
    next: nextStats,
    now,
  });
}

/**
 * Mark a profile as transiently failed. Applies exponential backoff cooldown.
 * Cooldown times: 1min, 5min, 25min, max 1 hour.
 * Uses store lock to avoid overwriting concurrent usage updates.
 */
export async function markAuthProfileCooldown(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
  runId?: string;
}): Promise<void> {
  await markAuthProfileFailure({
    store: params.store,
    profileId: params.profileId,
    reason: "unknown",
    agentDir: params.agentDir,
    runId: params.runId,
  });
}

/**
 * Clear cooldown for a profile (e.g., manual reset).
 * Uses store lock to avoid overwriting concurrent usage updates.
 */
export async function clearAuthProfileCooldown(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
}): Promise<void> {
  const { store, profileId, agentDir } = params;
  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      if (!freshStore.usageStats?.[profileId]) {
        return false;
      }

      updateUsageStatsEntry(freshStore, profileId, (existing) =>
        resetUsageStats(existing, {
          usageCooldownUntil: undefined,
          usageCooldownReason: undefined,
        }),
      );
      return true;
    },
  });
  if (updated) {
    store.usageStats = updated.usageStats;
    return;
  }
  if (!store.usageStats?.[profileId]) {
    return;
  }

  updateUsageStatsEntry(store, profileId, (existing) =>
    resetUsageStats(existing, { usageCooldownUntil: undefined, usageCooldownReason: undefined }),
  );
}

/**
 * Set a deliberate per-account usage cooldown: a meter window at 100% (cool
 * until the window resets) or a genuine rate-limit burst (a 1h floor). This is
 * distinct from the transient failover backoff `markAuthProfileFailure` writes
 * to `cooldownUntil`:
 *
 * - Extend-only: never shrinks a longer window (a short burst cooldown cannot
 *   undercut a long meter window), so concurrent writers compose idempotently.
 * - NOT bypassed for aggregators: unlike the transient backoff, a confirmed
 *   usage cooldown sidelines openrouter/kilocode too (operator decision B —
 *   see `isProfileInCooldown`).
 *
 * Lock-aware: the extend runs inside the cross-process store lock, so a second
 * process that races past its own in-memory guard still composes to a no-op.
 */
export async function markProfileUsageCooldown(params: {
  store: AuthProfileStore;
  profileId: string;
  until: number;
  reason?: string;
  agentDir?: string;
}): Promise<void> {
  const { store, profileId, until, reason, agentDir } = params;
  if (typeof until !== "number" || !Number.isFinite(until) || until <= 0) {
    return;
  }
  if (!store.profiles[profileId]) {
    return;
  }

  const applyExtend = (existing: ProfileUsageStats | undefined): ProfileUsageStats => {
    const current = existing?.usageCooldownUntil;
    // Never shrink a longer window (e.g. a meter reset) with a shorter one.
    if (typeof current === "number" && Number.isFinite(current) && current >= until) {
      return existing ?? {};
    }
    return {
      ...existing,
      usageCooldownUntil: until,
      usageCooldownReason: reason ?? existing?.usageCooldownReason,
    };
  };

  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      if (!freshStore.profiles[profileId]) {
        return false;
      }
      updateUsageStatsEntry(freshStore, profileId, applyExtend);
      return true;
    },
  });
  if (updated) {
    store.usageStats = updated.usageStats;
    return;
  }
  if (!store.profiles[profileId]) {
    return;
  }
  updateUsageStatsEntry(store, profileId, applyExtend);
}

/**
 * Clear only the deliberate usage cooldown for a profile, leaving the
 * transient failover backoff (`cooldownUntil`/`disabledUntil`) to expire on
 * its own. Lock-aware. Use `clearAuthProfileCooldown` for a full reset.
 */
export async function clearProfileUsageCooldown(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
}): Promise<void> {
  const { store, profileId, agentDir } = params;
  const clear = (existing: ProfileUsageStats | undefined): ProfileUsageStats => ({
    ...existing,
    usageCooldownUntil: undefined,
    usageCooldownReason: undefined,
  });
  const updated = await authProfileUsageDeps.updateAuthProfileStoreWithLock({
    agentDir,
    updater: (freshStore) => {
      if (typeof freshStore.usageStats?.[profileId]?.usageCooldownUntil !== "number") {
        return false;
      }
      updateUsageStatsEntry(freshStore, profileId, clear);
      return true;
    },
  });
  if (updated) {
    store.usageStats = updated.usageStats;
    return;
  }
  if (typeof store.usageStats?.[profileId]?.usageCooldownUntil !== "number") {
    return;
  }
  updateUsageStatsEntry(store, profileId, clear);
}
