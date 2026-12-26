import type { AuthProfileStore, ProfileModelCooldown, ProfileUsageStats } from "./types.js";

/** Hard ceiling on per-model cooldown entries stored on a single profile. */
export const MAX_MODEL_COOLDOWNS_PER_PROFILE = 64;
const MAX_REASON_LENGTH = 80;
const MAX_TRACE_ID_LENGTH = 160;
const MAX_UPSTREAM_ERROR_LENGTH = 240;
const FORBIDDEN_MODEL_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Why a router rests an account on one model when that is no usage limit: no sign-in for it, or a model it doesn't serve. */
const NO_LIMIT_REASONS = new Set(["auth_unavailable", "auth_not_found", "upstream_404_served_model"]);

/** Whether a router's refusal or rest with this reason is no usage limit. */
export function isNoLimitReason(reason: string | undefined): boolean {
  return reason !== undefined && NO_LIMIT_REASONS.has(reason.trim().toLowerCase());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Canonical storage key for a per-model cooldown entry (trimmed, lower-cased). */
export function normalizeModelCooldownKey(modelId: string): string {
  return modelId.trim().toLowerCase();
}

function sanitizeText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function parseEntry(raw: unknown, now: number): ProfileModelCooldown | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const until = raw.until;
  if (typeof until !== "number" || !Number.isFinite(until) || until <= now) {
    return undefined;
  }
  const reason = sanitizeText(raw.reason, MAX_REASON_LENGTH) ?? "cooldown";
  const traceId = sanitizeText(raw.traceId, MAX_TRACE_ID_LENGTH);
  const upstreamError = sanitizeText(raw.upstreamError, MAX_UPSTREAM_ERROR_LENGTH);
  return {
    until,
    ...(raw.untilGiven === true ? { untilGiven: true as const } : {}),
    reason,
    ...(traceId ? { traceId } : {}),
    ...(upstreamError ? { upstreamError } : {}),
  };
}

/**
 * Sanitize and prune expired per-model cooldowns, enforcing the per-profile cap.
 * Pure function with injected `now`; returns undefined when no active entries remain.
 */
export function pruneModelCooldowns(raw: unknown, now: number): Record<string, ProfileModelCooldown> | undefined {
  if (!Number.isFinite(now) || !isRecord(raw)) {
    return undefined;
  }
  const kept: Array<[string, ProfileModelCooldown]> = [];
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = normalizeModelCooldownKey(rawKey);
    if (!key || FORBIDDEN_MODEL_KEYS.has(key)) {
      continue;
    }
    const entry = parseEntry(value, now);
    if (entry) {
      kept.push([key, entry]);
    }
  }
  if (kept.length === 0) {
    return undefined;
  }
  if (kept.length > MAX_MODEL_COOLDOWNS_PER_PROFILE) {
    // Retain the longest-lived active cooldowns when the cap is exceeded.
    kept.sort((a, b) => b[1].until - a[1].until);
    kept.length = MAX_MODEL_COOLDOWNS_PER_PROFILE;
  }
  const out: Record<string, ProfileModelCooldown> = {};
  for (const [key, entry] of kept) {
    out[key] = entry;
  }
  return out;
}

/**
 * Point lookup for an active per-model cooldown on `(profileId, modelId)`.
 * Prunes an expired entry in-place on read without scanning other profiles or models.
 */
export function getActiveModelCooldown(
  store: AuthProfileStore,
  profileId: string,
  modelId: string,
  now: number = Date.now(),
): ProfileModelCooldown | undefined {
  if (!Number.isFinite(now)) {
    return undefined;
  }
  const stats = store.usageStats?.[profileId];
  const map = stats?.modelCooldowns;
  if (!map) {
    return undefined;
  }
  const key = normalizeModelCooldownKey(modelId);
  if (!key || FORBIDDEN_MODEL_KEYS.has(key) || !Object.hasOwn(map, key)) {
    return undefined;
  }
  const entry = parseEntry(map[key], now);
  if (!entry) {
    delete map[key];
    if (Object.keys(map).length === 0) {
      stats.modelCooldowns = undefined;
    }
    return undefined;
  }
  return entry;
}

/** True when `(profileId, modelId)` currently has an active per-model cooldown. */
export function isProfileModelInCooldown(
  store: AuthProfileStore,
  profileId: string,
  modelId: string,
  now: number = Date.now(),
): boolean {
  return getActiveModelCooldown(store, profileId, modelId, now) !== undefined;
}

/**
 * Pure update step for recording one per-model cooldown on a `ProfileUsageStats` record.
 * Prunes expired entries on write and extends (never shortens) an already-active longer window.
 */
export function applyModelCooldownUpdate(
  existing: ProfileUsageStats | undefined,
  params: {
    modelId: string;
    until: number;
    untilGiven?: boolean;
    reason: string;
    traceId?: string;
    upstreamError?: string;
    now: number;
  },
): ProfileUsageStats | undefined {
  const key = normalizeModelCooldownKey(params.modelId);
  if (
    !key ||
    FORBIDDEN_MODEL_KEYS.has(key) ||
    !Number.isFinite(params.now) ||
    typeof params.until !== "number" ||
    !Number.isFinite(params.until) ||
    params.until <= params.now
  ) {
    return undefined;
  }
  const pruned = pruneModelCooldowns(existing?.modelCooldowns, params.now) ?? {};
  const current = Object.hasOwn(pruned, key) ? pruned[key] : undefined;
  const nextUntil = current && current.until > params.until ? current.until : params.until;
  const given = nextUntil === params.until ? params.untilGiven : current?.untilGiven;
  const traceId = sanitizeText(params.traceId, MAX_TRACE_ID_LENGTH) ?? current?.traceId;
  const upstreamError = sanitizeText(params.upstreamError, MAX_UPSTREAM_ERROR_LENGTH) ?? current?.upstreamError;
  pruned[key] = {
    until: nextUntil,
    ...(given ? { untilGiven: true as const } : {}),
    reason: sanitizeText(params.reason, MAX_REASON_LENGTH) ?? current?.reason ?? "cooldown",
    ...(traceId ? { traceId } : {}),
    ...(upstreamError ? { upstreamError } : {}),
  };
  const nextLastFailureAt =
    typeof existing?.lastFailureAt === "number" && Number.isFinite(existing.lastFailureAt)
      ? Math.max(existing.lastFailureAt, params.now)
      : params.now;
  return {
    ...existing,
    lastFailureAt: nextLastFailureAt,
    modelCooldowns: pruneModelCooldowns(pruned, params.now),
  };
}
