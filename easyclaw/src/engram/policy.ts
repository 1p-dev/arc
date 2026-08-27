import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY } from "../memory-spaces/provider.js";
import type { EngramMemorySettings, EngramPendingWork, EngramQueueReason } from "./types.js";

const MINIMUM_START_INTERVAL_MINUTES = 60;

export const ENGRAM_PERIODIC_CLEANUP_PENDING_KEY = "cleanup:periodic";
export const ENGRAM_PERIODIC_CLEANUP_SUCCESS_INTERVAL = 15;
export const ENGRAM_PERIODIC_CLEANUP_MIN_INTERVAL_MS = 14 * 24 * 60 * 60_000;

/**
 * Health-check delivery (agency-agent#627). A steer is refused whenever the run
 * is not streaming at that exact instant, which on a working sleep run is most
 * of the time: the model request is in flight, or a tool is executing. The
 * observed gap between a tool result and the next streamed token was a few
 * seconds, so a short, patient retry wins where one attempt loses.
 */
export const ENGRAM_HEALTH_STEER_DELAY_MS = 2_000;
/** Extra attempts after the first: ~2 minutes of patience, then the fallback. */
export const ENGRAM_HEALTH_STEER_ATTEMPTS = 60;
/**
 * How many times the reply deadline may be rolled forward while the health turn
 * is still undelivered. An undelivered check must not be counted against a run
 * that is working, but a genuinely wedged run still has to die, so the budget is
 * bounded rather than open.
 */
export const ENGRAM_HEALTH_DELIVERY_EXTENSIONS = 3;
/**
 * How far the run lease outlives the reply deadline it protects.
 *
 * They used to be set to the same instant, and `healthTick` runs the expired-
 * lease sweep BEFORE the health supervisor with the same clock. The sweep
 * therefore always won the tie, so every reply-window miss was reported in the
 * sweep's generic words -- "Engram run missed its health-check deadline" --
 * and the supervisor's accurate branch was unreachable. The grace lets the
 * supervisor speak first while still leaving a genuinely orphaned lease to be
 * recovered a moment later.
 */
export const ENGRAM_HEALTH_LEASE_GRACE_MS = 30_000;

export function withRequiredInitialCleanup(
  memory: EngramMemorySettings,
  pending: EngramPendingWork,
): EngramPendingWork {
  if (
    !memory.initialCleanupPending ||
    pending.pendingKeys.includes(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY)
  ) {
    return pending;
  }
  return {
    ...pending,
    hasWork: true,
    pendingKeys: [...pending.pendingKeys, MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
  };
}

export function engramCleanupModeFromPendingKeys(
  pendingKeys: readonly string[],
): "none" | "first_sleep" | "periodic" {
  if (pendingKeys.includes(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY)) return "first_sleep";
  if (pendingKeys.includes(ENGRAM_PERIODIC_CLEANUP_PENDING_KEY)) return "periodic";
  return "none";
}

export type EngramAutomaticCandidate = {
  slug: string;
  reason: Exclude<EngramQueueReason, "manual">;
  priority: number;
  notBeforeAt: number;
};

export function isPeriodicEngramCleanupDue(params: {
  successfulRunsSinceCleanup: number;
  lastCleanupAttemptAt: string | null;
  now: number;
}): boolean {
  if (params.successfulRunsSinceCleanup + 1 < ENGRAM_PERIODIC_CLEANUP_SUCCESS_INTERVAL)
    return false;
  const lastAttemptAt = parsedTime(params.lastCleanupAttemptAt);
  return (
    lastAttemptAt === null || params.now - lastAttemptAt >= ENGRAM_PERIODIC_CLEANUP_MIN_INTERVAL_MS
  );
}

function parsedTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function evaluateAutomaticEngramCandidate(params: {
  memory: EngramMemorySettings;
  pending: EngramPendingWork;
  now: number;
  minStartIntervalMinutes: number;
}): EngramAutomaticCandidate | null {
  const { memory, now } = params;
  const pending = withRequiredInitialCleanup(memory, params.pending);
  if (!memory.sleepEnabled || !pending.hasWork) return null;

  const timeAnchor =
    parsedTime(memory.lastSleepAt) ??
    parsedTime(memory.discoveredAt) ??
    parsedTime(memory.migratedAt);
  const dueByTime =
    pending.inboxFiles > 0 &&
    timeAnchor !== null &&
    now - timeAnchor >= memory.thresholdMinutes * 60_000;
  const dueByFiles = pending.inboxFiles >= memory.thresholdFiles && pending.inboxFiles > 0;
  const dueByZone = pending.hasZoneWork;
  const dueByCleanup = pending.pendingKeys.includes(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY);
  if (!dueByFiles && !dueByTime && !dueByZone && !dueByCleanup) return null;

  const intervalMinutes = Math.max(
    MINIMUM_START_INTERVAL_MINUTES,
    Math.trunc(params.minStartIntervalMinutes),
  );
  const lastStartedAt = parsedTime(memory.lastStartedAt);
  const notBeforeAt = Math.max(
    now,
    lastStartedAt === null ? now : lastStartedAt + intervalMinutes * 60_000,
  );
  const reason: EngramAutomaticCandidate["reason"] = dueByFiles
    ? "files"
    : dueByTime
      ? "minutes"
      : "zone";
  return {
    slug: memory.slug,
    reason,
    priority: reason === "files" ? 30 : reason === "minutes" ? 20 : 10,
    notBeforeAt,
  };
}

export function verifiedEngramProgress(
  before: readonly string[],
  after: readonly string[],
): boolean {
  if (after.length >= before.length) return false;
  const original = new Set(before);
  return after.every((key) => original.has(key));
}
