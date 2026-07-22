import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY } from "../memory-spaces/provider.js";
import type { EngramMemorySettings, EngramPendingWork, EngramQueueReason } from "./types.js";

const MINIMUM_START_INTERVAL_MINUTES = 60;

export const ENGRAM_PERIODIC_CLEANUP_PENDING_KEY = "cleanup:periodic";
export const ENGRAM_PERIODIC_CLEANUP_SUCCESS_INTERVAL = 15;
export const ENGRAM_PERIODIC_CLEANUP_MIN_INTERVAL_MS = 14 * 24 * 60 * 60_000;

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
