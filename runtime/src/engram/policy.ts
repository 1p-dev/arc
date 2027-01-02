import { MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY } from "../memory-spaces/provider.js";
import {
  ENGRAM_TIMER_MIN_INBOX_FILES,
  ENGRAM_TIMER_STALE_MINUTES,
  type EngramMemorySettings,
  type EngramPendingWork,
  type EngramQueueReason,
} from "./types.js";

export const ENGRAM_MINIMUM_START_INTERVAL_MINUTES = 60;
const MINIMUM_START_INTERVAL_MINUTES = ENGRAM_MINIMUM_START_INTERVAL_MINUTES;

export const ENGRAM_BATCH_REFERENCE_CONTEXT_TOKENS = 200_000;
export const ENGRAM_BATCH_BASE_MAX_ITEMS = 25;
export const ENGRAM_BATCH_MIN_ITEMS = 5;
export const ENGRAM_BATCH_MAX_ITEMS = 75;
export const ENGRAM_BATCH_BASE_MAX_BYTES = 128 * 1024;
export const ENGRAM_BATCH_MIN_BYTES = 32 * 1024;
export const ENGRAM_BATCH_MAX_BYTES = 384 * 1024;
/** Conservative per-item byte estimate when a pending key carries no size (e.g. organize-once or stub adapter). */
export const ENGRAM_BATCH_UNKNOWN_ITEM_ESTIMATE_BYTES = 4 * 1024;

export type EngramAdmissionBudget = {
  maxItems: number;
  maxBytes: number;
  contextWindowTokens: number;
};

export type EngramAdmissionBatch = {
  pending: EngramPendingWork;
  truncated: boolean;
  totalOrdinaryItems: number;
  admittedOrdinaryItems: number;
  admittedBytes: number;
  totalPendingInboxFiles: number;
};

export const ENGRAM_PERIODIC_CLEANUP_PENDING_KEY = "cleanup:periodic";
export const ENGRAM_PERIODIC_CLEANUP_SUCCESS_INTERVAL = 15;
export const ENGRAM_PERIODIC_CLEANUP_MIN_INTERVAL_MS = 14 * 24 * 60 * 60_000;

/**
 * Health-check delivery (old tracker #627). A steer is refused whenever the run
 * is not streaming at that exact instant. On mai a single model generation ran
 * for 2 min 19 s with every two-second attempt refused, so the window is only
 * BETWEEN turns, not "most of the time". Delivery is therefore opportunistic:
 * the retry gives the probe a fair chance to land in a gap, and liveness is
 * judged from the run's own activity, never from whether the probe landed.
 */
export const ENGRAM_HEALTH_STEER_DELAY_MS = 2_000;
/** Extra attempts after the first: ~2 minutes of patience, then the fallback. */
export const ENGRAM_HEALTH_STEER_ATTEMPTS = 60;
/**
 * How long a run may go without writing anything to its session before an
 * unanswered health check is treated as a stall. Wall clock, deliberately: the
 * first fix counted coordinator ticks (five seconds each) and killed a healthy
 * run twenty seconds after asking.
 *
 * Sized against the longest HEALTHY silence, which is one full-length model
 * generation: `updated_at` moves on every transcript write and on nothing
 * else, and a model mid-generation writes nothing until the message completes.
 * Nothing in the stack bounds that generation. The Anthropic and OpenAI SDK
 * timeouts (ten minutes) are armed around `fetch` and cleared when it
 * resolves, i.e. when the HEADERS arrive; the streamed body is unbounded. The
 * runner's own first-content timeout bounds time-to-first-token only. So the
 * bound is `max_tokens / throughput`: the catalog gives opus-5, sonnet-5 and
 * codex 128,000 output tokens, and mai measured 103-113 tok/s, so a full-length
 * generation is ~20 minutes. Thirty clears it at >= 71 tok/s.
 *
 * The customer's complaint was healthy runs killed while working, so a false
 * "silent" fault is the worse error, and a genuinely wedged run lingering
 * thirty minutes instead of fifteen is a cost we take. A stalled stream is
 * bounded by nothing else, so faulting it as silent here is not just
 * acceptable but the only thing that would ever end it.
 */
export const ENGRAM_RUN_IDLE_LIMIT_MS = 30 * 60_000;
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
  if (!memory.initialCleanupPending || pending.pendingKeys.includes(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY)) {
    return pending;
  }
  return {
    ...pending,
    hasWork: true,
    pendingKeys: [...pending.pendingKeys, MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY],
  };
}

export function engramCleanupModeFromPendingKeys(pendingKeys: readonly string[]): "none" | "first_sleep" | "periodic" {
  if (pendingKeys.includes(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY)) {
    return "first_sleep";
  }
  if (pendingKeys.includes(ENGRAM_PERIODIC_CLEANUP_PENDING_KEY)) {
    return "periodic";
  }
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
  if (params.successfulRunsSinceCleanup + 1 < ENGRAM_PERIODIC_CLEANUP_SUCCESS_INTERVAL) {
    return false;
  }
  const lastAttemptAt = parsedTime(params.lastCleanupAttemptAt);
  return lastAttemptAt === null || params.now - lastAttemptAt >= ENGRAM_PERIODIC_CLEANUP_MIN_INTERVAL_MS;
}

function parsedTime(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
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
  if (!memory.sleepEnabled || !pending.hasWork) {
    return null;
  }
  // The space's own cooldown (#710): it waits, the others do not.
  if (memory.cooldownUntil !== null && memory.cooldownUntil > now) {
    return null;
  }

  const timeAnchor = parsedTime(memory.lastSleepAt) ?? parsedTime(memory.discoveredAt) ?? parsedTime(memory.migratedAt);
  // The timer path waits for a few notes: a run costs the same tokens whether it
  // handles one note or many. The floor never exceeds the space's own file
  // threshold, and a space below the floor still sleeps once its anchor is stale.
  const timerFloorFiles = Math.min(ENGRAM_TIMER_MIN_INBOX_FILES, memory.thresholdFiles);
  const timerStaleMinutes = Math.max(memory.thresholdMinutes, ENGRAM_TIMER_STALE_MINUTES);
  const anchorAgeMs = timeAnchor === null ? null : now - timeAnchor;
  const dueByTime =
    pending.inboxFiles > 0 &&
    anchorAgeMs !== null &&
    anchorAgeMs >= memory.thresholdMinutes * 60_000 &&
    (pending.inboxFiles >= timerFloorFiles || anchorAgeMs >= timerStaleMinutes * 60_000);
  const dueByFiles = pending.inboxFiles >= memory.thresholdFiles && pending.inboxFiles > 0;
  const dueByZone = pending.hasZoneWork;
  const dueByCleanup =
    (memory.lastSleepAt !== null || pending.inboxFiles > 0 || pending.cleanupHasContent !== false) &&
    pending.pendingKeys.includes(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY);
  if (!dueByFiles && !dueByTime && !dueByZone && !dueByCleanup) {
    return null;
  }

  const intervalMinutes = Math.max(MINIMUM_START_INTERVAL_MINUTES, Math.trunc(params.minStartIntervalMinutes));
  const lastStartedAt = parsedTime(memory.lastStartedAt);
  const notBeforeAt = Math.max(now, lastStartedAt === null ? now : lastStartedAt + intervalMinutes * 60_000);
  const reason: EngramAutomaticCandidate["reason"] = dueByFiles ? "files" : dueByTime ? "minutes" : "zone";
  return {
    slug: memory.slug,
    reason,
    priority: reason === "files" ? 30 : reason === "minutes" ? 20 : 10,
    notBeforeAt,
  };
}

/**
 * Did this run clear the work it was ADMITTED for?
 *
 * It used to ask a different question -- "is what remains a shrunken subset of
 * what we started with" -- which fails the moment a new inbox item arrives while
 * the run is working. On a Memory Space taking notes continuously that is
 * unavoidable, and it faulted runs that had finished everything in front of
 * them (old tracker #644). Proof from mai run `dc27ddd6`: pendingBefore 6,
 * pendingAfter 1, faulted. Six to one passed the count clause, so only the
 * subset clause could have failed it, so the single remaining key was not one
 * of the six. The run's own summary said `processed: 6, remaining: 0`.
 *
 * So keys that were never admitted are ignored. They are not evidence about
 * this run: nobody promised the inbox would stand still for ten minutes.
 *
 * Everything else is unchanged. A run that clears nothing still fails, a run
 * that clears some of its admitted work still passes, and an empty admitted set
 * still fails.
 *
 * `after` must name every admitted key that is still pending. One check reports
 * a limited number of each inbox's or zone's entries (`PENDING_ENTRIES_MAX`),
 * so the completion check asks for the admitted keys by name
 * (`admittedPendingKeys`); read off a report stopped at the limit, entries that
 * arrived during the run took the place of admitted, unhandled ones, and a run
 * that handled nothing passed (#13).
 */
export function verifiedEngramProgress(before: readonly string[], after: readonly string[]): boolean {
  const admitted = new Set(before);
  const admittedStillPending = after.filter((key) => admitted.has(key));
  return admittedStillPending.length < before.length;
}

/**
 * Bound one Engram run's admitted item count and total inbox/zone bytes against
 * the routed model's context window. Scaled from a 200k reference (25 items /
 * 128 KiB) up to a 3x cap (75 items / 384 KiB at >=600k, e.g. 1M models) and
 * down to 0.25x (5 items / 32 KiB) for smaller windows.
 */
export function resolveEngramAdmissionBudget(contextWindowTokens: number | undefined): EngramAdmissionBudget {
  const resolvedTokens =
    typeof contextWindowTokens === "number" && Number.isFinite(contextWindowTokens) && contextWindowTokens > 0
      ? Math.trunc(contextWindowTokens)
      : ENGRAM_BATCH_REFERENCE_CONTEXT_TOKENS;
  const scale = Math.min(3, Math.max(0.25, resolvedTokens / ENGRAM_BATCH_REFERENCE_CONTEXT_TOKENS));
  const maxItems = Math.min(
    ENGRAM_BATCH_MAX_ITEMS,
    Math.max(ENGRAM_BATCH_MIN_ITEMS, Math.floor(ENGRAM_BATCH_BASE_MAX_ITEMS * scale)),
  );
  const maxBytes = Math.min(
    ENGRAM_BATCH_MAX_BYTES,
    Math.max(ENGRAM_BATCH_MIN_BYTES, Math.floor(ENGRAM_BATCH_BASE_MAX_BYTES * scale)),
  );
  return {
    maxItems,
    maxBytes,
    /* secret-scan-ok -- context window token count */ contextWindowTokens: resolvedTokens,
  };
}

function isCleanupPendingKey(key: string): boolean {
  return key === MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY || key === ENGRAM_PERIODIC_CLEANUP_PENDING_KEY;
}

/**
 * Select one deterministic FIFO batch of ordinary pending items within `budget`,
 * retaining any due cleanup keys alongside it. Always admits at least one
 * ordinary item when any exists so a single large file (<=1 MiB) never wedges
 * a Memory Space.
 */
export function selectEngramAdmissionBatch(
  pending: EngramPendingWork,
  budget: EngramAdmissionBudget,
): EngramAdmissionBatch {
  const seen = new Set<string>();
  const cleanupKeys: string[] = [];
  const ordinaryKeys: string[] = [];
  for (const key of pending.pendingKeys) {
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (isCleanupPendingKey(key)) {
      cleanupKeys.push(key);
    } else {
      ordinaryKeys.push(key);
    }
  }

  const sizeByKey = new Map<string, number>();
  for (const entry of pending.inboxEntries ?? []) {
    sizeByKey.set(`inbox:${entry.name}`, Math.max(0, entry.sizeBytes));
  }

  const selectedOrdinary: string[] = [];
  let admittedBytes = 0;
  for (const key of ordinaryKeys) {
    const itemBytes = sizeByKey.get(key) ?? ENGRAM_BATCH_UNKNOWN_ITEM_ESTIMATE_BYTES;
    if (selectedOrdinary.length === 0) {
      selectedOrdinary.push(key);
      admittedBytes += itemBytes;
      continue;
    }
    if (selectedOrdinary.length + 1 > budget.maxItems || admittedBytes + itemBytes > budget.maxBytes) {
      break;
    }
    selectedOrdinary.push(key);
    admittedBytes += itemBytes;
  }

  const admittedKeys = [...selectedOrdinary, ...cleanupKeys];
  const admittedSet = new Set(admittedKeys);
  const admittedInboxCount = selectedOrdinary.filter((key) => key.startsWith("inbox:")).length;
  const admittedZoneCount = selectedOrdinary.filter((key) => key.startsWith("zone:")).length;
  const totalInboxCount = Math.max(
    pending.inboxFiles,
    pending.inboxEntries?.length ?? 0,
    ordinaryKeys.filter((key) => key.startsWith("inbox:")).length,
  );
  const truncated = selectedOrdinary.length < ordinaryKeys.length;

  return {
    pending: {
      hasWork: admittedKeys.length > 0,
      inboxFiles: admittedInboxCount,
      pendingKeys: admittedKeys,
      hasZoneWork: admittedZoneCount > 0,
      ...(pending.inboxEntries
        ? {
            inboxEntries: pending.inboxEntries.filter((entry) => admittedSet.has(`inbox:${entry.name}`)),
          }
        : {}),
      ...(truncated ? { totalPendingInboxFiles: totalInboxCount } : {}),
    },
    truncated,
    totalOrdinaryItems: ordinaryKeys.length,
    admittedOrdinaryItems: selectedOrdinary.length,
    admittedBytes,
    totalPendingInboxFiles: totalInboxCount,
  };
}
