/**
 * Pure selection and backoff rules for periodic usage checks during a long usage-limit pause.
 *
 * Only accounts paused for a usage limit, with an already-valid stored credential
 * and a bounded usage meter, are selected. When in doubt, skip the account.
 */

import {
  isManagedInfrastructureCredential,
  resolveTokenExpiryState,
} from "../agents/auth-profiles/credential-state.js";
import { isNoLimitReason, pruneModelCooldowns } from "../agents/auth-profiles/model-cooldowns.js";
import type { AuthProfileCredential, AuthProfileStore, ProfileUsageStats } from "../agents/auth-profiles/types.js";
import { isVirtualAccountCredential } from "../agents/auth-profiles/virtual-account-fields.js";
import { normalizeProviderId } from "../agents/provider-id.js";
import { hasInFlightOAuthRefresh, hasTerminalOAuthRefreshEvidence } from "../canon/availability.js";
import type { PlayerOneConfig } from "../config/config.js";
import { isMeteredVirtualAccountCredential, usageReadSkipOf } from "../infra/provider-usage.auth.js";
import { resolveProviderUsagePolicy } from "../infra/provider-usage.orchestrator.js";
import { resolveUsageProviderId } from "../infra/provider-usage.shared.js";
import type { UsageProviderId } from "../infra/provider-usage.types.js";
import { resolveProviderUsageMetadataFromManifests } from "../plugins/providers.js";

const MINUTE_MS = 60_000;

/** Pauses with at most 10 minutes left expire on their own and are not polled in the background. */
export const LONG_PAUSE_MIN_REMAINING_MS = 10 * MINUTE_MS;
/** Minimum wait after a pause begins before the first check (never below the provider's normal interval). */
export const PAUSE_RECHECK_MIN_INITIAL_DELAY_MS = 5 * MINUTE_MS;
/** Per-account recheck backoff ladder while a long pause stays active: 15m -> 30m -> 60m cap. */
export const PAUSE_RECHECK_BASE_BACKOFF_MS = 15 * MINUTE_MS;
export const PAUSE_RECHECK_MAX_BACKOFF_MS = 60 * MINUTE_MS;

const USAGE_LIMIT_MODEL_COOLDOWN_REASONS: ReadonlySet<string> = new Set([
  "model_cooldown",
  "model_quota_exhausted",
  "model_rate_limit",
  "quota_exhausted",
  "rate_limit",
  "rate_limit_exceeded",
  "usage_limit_reached",
]);

export type PausedUsageCandidate = {
  profileId: string;
  provider: string;
  usageProvider: UsageProviderId;
  isVirtual: boolean;
  /** Latest meter-verifiable active usage-limit pause deadline on this account (epoch ms). */
  until: number;
  /** Latest failure or pause-start timestamp, used to space the first check and detect a new pause. */
  pauseAnchorAt?: number;
  /** Minimum delay after `pauseAnchorAt` before the first background usage check. */
  initialDelayMs: number;
  holdsKey: string;
};

export type PauseRecheckState = {
  anchorAt?: number;
  checks: number;
  nextCheckAt: number;
  lastCheckedAt: number;
};

/** Backoff after `checks` consecutive background checks still found the account paused (`15m -> 30m -> 60m`). */
export function computePauseRecheckBackoffMs(checks: number): number {
  const count = Math.max(1, Math.floor(checks));
  return Math.min(PAUSE_RECHECK_MAX_BACKOFF_MS, PAUSE_RECHECK_BASE_BACKOFF_MS * 2 ** (count - 1));
}

export function finiteTimestamp(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function holdsFingerprint(stats: ProfileUsageStats, now: number): string {
  const active = (u: number | undefined) => (u !== undefined && Number.isFinite(u) && u > now ? u : null);
  const models = pruneModelCooldowns(stats.modelCooldowns, now);
  const sorted = models ? Object.entries(models).toSorted(([a], [b]) => a.localeCompare(b)) : null;
  const [usage, disabled] = [active(stats.usageCooldownUntil), active(stats.disabledUntil)];
  const holds = [finiteTimestamp(stats.lastFailureAt) ?? null, usage, active(stats.cooldownUntil), disabled];
  const reasons = [usage !== null ? stats.usageCooldownReason : null, disabled !== null ? stats.disabledReason : null];
  return JSON.stringify([holds, reasons, sorted?.map(([k, v]) => [k, v.until, v.reason]) ?? null]);
}

function latestFiniteTimestamp(...values: Array<number | undefined>): number | undefined {
  let latest: number | undefined;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && (latest === undefined || value > latest)) {
      latest = value;
    }
  }
  return latest;
}

function isUsageLimitModelCooldownReason(reason: string | undefined): boolean {
  if (typeof reason !== "string" || isNoLimitReason(reason)) {
    return false;
  }
  return USAGE_LIMIT_MODEL_COOLDOWN_REASONS.has(reason.trim().toLowerCase());
}

function hasAlreadyValidStoredToken(cred: AuthProfileCredential, now: number): boolean {
  if (cred.type === "oauth") {
    const expires = finiteTimestamp(cred.expires);
    return expires !== undefined && expires > now;
  }
  if (cred.type === "token") {
    const expiryState = resolveTokenExpiryState(cred.expires, now);
    return expiryState !== "expired" && expiryState !== "invalid_expires";
  }
  return true;
}

function resolveUsageLimitPauseUntil(
  stats: ProfileUsageStats,
  now: number,
  options: { includeModelCooldowns: boolean },
): number | undefined {
  let latest: number | undefined;
  const consider = (until: number | undefined): void => {
    const valid = finiteTimestamp(until);
    if (valid !== undefined && valid > now && (latest === undefined || valid > latest)) {
      latest = valid;
    }
  };
  consider(stats.usageCooldownUntil);
  if (options.includeModelCooldowns) {
    const activeModels = pruneModelCooldowns(stats.modelCooldowns, now);
    if (activeModels) {
      for (const entry of Object.values(activeModels)) {
        if (!isUsageLimitModelCooldownReason(entry.reason)) {
          return undefined;
        }
        consider(entry.until);
      }
    }
  }
  return latest;
}

/** Fast pre-check before loading config: true only when some profile has an active long usage-limit pause. */
export function hasAnyLongUsagePause(store: AuthProfileStore, now: number): boolean {
  if (!Number.isFinite(now) || !store.usageStats) {
    return false;
  }
  return Object.values(store.usageStats).some((stats) => {
    if (!stats) {
      return false;
    }
    const usageUntil = finiteTimestamp(stats.usageCooldownUntil);
    if (usageUntil !== undefined && usageUntil - now > LONG_PAUSE_MIN_REMAINING_MS) {
      return true;
    }
    const activeModels = pruneModelCooldowns(stats.modelCooldowns, now);
    return (
      activeModels !== undefined &&
      Object.values(activeModels).some(
        (entry) => isUsageLimitModelCooldownReason(entry.reason) && entry.until - now > LONG_PAUSE_MIN_REMAINING_MS,
      )
    );
  });
}

/**
 * Pure selection of connected accounts currently resting in a long usage-limit
 * pause with an already-valid token and a bounded usage meter.
 */
export function selectLongPausedAccounts(params: {
  store: AuthProfileStore;
  now: number;
  config?: PlayerOneConfig;
}): PausedUsageCandidate[] {
  const { store, now, config } = params;
  if (!Number.isFinite(now)) {
    return [];
  }
  const usageStats = store.usageStats;
  if (!usageStats) {
    return [];
  }

  const candidates: PausedUsageCandidate[] = [];
  for (const [profileId, stats] of Object.entries(usageStats)) {
    if (!stats) {
      continue;
    }
    const cred = store.profiles[profileId];
    if (!cred || cred.type === "machine" || isManagedInfrastructureCredential(cred)) {
      continue;
    }
    if (!hasAlreadyValidStoredToken(cred, now)) {
      continue;
    }
    if (usageReadSkipOf(store, profileId, now) !== undefined) {
      continue;
    }
    if (
      hasTerminalOAuthRefreshEvidence(stats.oauthRefreshFailure) ||
      hasInFlightOAuthRefresh(stats.oauthRefreshFailure)
    ) {
      continue;
    }
    // Skip any account under a failure disable or transient failure backoff (timeout,
    // overload, auth, etc.) so a healthy quota read never wipes an ordinary backoff.
    if ((finiteTimestamp(stats.disabledUntil) ?? 0) > now || (finiteTimestamp(stats.cooldownUntil) ?? 0) > now) {
      continue;
    }

    let usageProvider: UsageProviderId | undefined;
    let isVirtual = false;
    let includeModelCooldowns = true;

    if (isVirtualAccountCredential(cred)) {
      if (cred.accountKind === "api") {
        continue;
      }
      if (!isMeteredVirtualAccountCredential(cred, config ? { config } : undefined)) {
        continue;
      }
      usageProvider = normalizeProviderId(cred.provider) || cred.provider;
      isVirtual = true;
    } else {
      usageProvider = resolveUsageProviderId(cred.provider, config ? { config } : undefined);
      // Copilot's usage response carries no reset time, so reconciliation can never lift its pause.
      if (!usageProvider || usageProvider === "github-copilot") {
        continue;
      }
      const usageMeta = resolveProviderUsageMetadataFromManifests({ provider: usageProvider, config });
      if (
        (usageMeta?.authMode === "oauth-accounts" || usageMeta?.signInOnlyMeter === true) &&
        cred.type !== "oauth" &&
        cred.type !== "token"
      ) {
        continue;
      }
      const isCpaKeyBilling = usageMeta?.usageKind === "cpa-key-billing";
      if (usageMeta?.cooldownMeter === false && !isCpaKeyBilling) {
        continue;
      }
      includeModelCooldowns = !isCpaKeyBilling;
    }

    const policy = resolveProviderUsagePolicy(usageProvider, isVirtual);
    if (!policy.enabled || !policy.scheduled) {
      continue;
    }

    const until = resolveUsageLimitPauseUntil(stats, now, { includeModelCooldowns });
    if (until === undefined || until - now <= LONG_PAUSE_MIN_REMAINING_MS) {
      continue;
    }

    const pauseAnchorAt = latestFiniteTimestamp(stats.lastFailureAt, stats.usageCooldownStartedAt);
    const initialDelayMs = Math.max(PAUSE_RECHECK_MIN_INITIAL_DELAY_MS, policy.normalIntervalMs);
    candidates.push({
      profileId,
      provider: cred.provider,
      usageProvider,
      isVirtual,
      until,
      ...(pauseAnchorAt !== undefined ? { pauseAnchorAt } : {}),
      initialDelayMs,
      holdsKey: holdsFingerprint(stats, now),
    });
  }

  return candidates;
}
