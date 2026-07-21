import type { EngramMemorySettings, EngramPendingWork, EngramQueueReason } from "./types.js";

const MINIMUM_START_INTERVAL_MINUTES = 60;

export type EngramAutomaticCandidate = {
  slug: string;
  reason: Exclude<EngramQueueReason, "manual">;
  priority: number;
  notBeforeAt: number;
};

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
  const { memory, pending, now } = params;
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
  if (!dueByFiles && !dueByTime && !dueByZone) return null;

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
  if (after.length === 0) return before.length > 0;
  const remaining = new Set(after);
  return before.some((key) => !remaining.has(key));
}
