import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getPlayerOneDb } from "../player-one-db/database.js";
import {
  engramFailureSignature,
  engramRecoveredLeaseFailure,
  isParkableMemorySpaceFailure,
  isPermanentMemorySpaceFailure,
} from "./failure-classification.js";
import {
  ENGRAM_HEALTH_LEASE_GRACE_MS,
  ENGRAM_PERIODIC_CLEANUP_PENDING_KEY,
  engramCleanupModeFromPendingKeys,
  isPeriodicEngramCleanupDue,
  withRequiredInitialCleanup,
} from "./policy.js";
import type {
  EngramBaselineMaintenanceStatus,
  EngramCoordinatorSettings,
  EngramFailureClassification,
  EngramFailurePermanence,
  EngramFailureScope,
  EngramHeldBackNote,
  EngramLeaseRecovery,
  EngramMemoryDeletion,
  EngramLegacyMemorySpace,
  EngramMemorySettings,
  EngramPage,
  EngramQueueItem,
  EngramQueueReason,
  EngramRun,
  EngramRunDailySummary,
  EngramRunHistoryPage,
  EngramRunStatus,
  EngramRunTerminalStatus,
  EngramTargetBinding,
  EngramTriggerKind,
} from "./types.js";
import {
  ENGRAM_BASELINE_MAINTENANCE_RECHECK_MS,
  ENGRAM_RUN_DAILY_HISTORY_LIMIT,
  ENGRAM_RUN_DETAIL_HISTORY_LIMIT,
} from "./types.js";

type CoordinatorSettingsRow = {
  enabled: number;
  operator_paused: number;
  max_concurrent: number;
  scan_interval_seconds: number;
  min_start_interval_minutes: number;
  health_check_interval_minutes: number;
  health_reply_minutes: number;
  pause_on_resource_pressure: number;
  pause_on_low_capacity: number;
  capacity_reserve_percent: number;
  cooldown_until: number | null;
  consecutive_failures: number;
  last_failure_at: number | null;
  last_failure_reason: string | null;
  circuit_disabled_at: number | null;
  circuit_disabled_reason: string | null;
  probation_after_at: number | null;
  updated_at: string;
};

type MemorySettingsRow = {
  slug: string;
  title: string | null;
  sleep_enabled: number;
  threshold_files: number;
  threshold_minutes: number;
  discovered_at: string | null;
  last_sleep_at: string | null;
  last_started_at: string | null;
  fault_at: string | null;
  fault_reason: string | null;
  fault_scope: EngramFailureScope | null;
  fault_permanence: EngramFailurePermanence | null;
  fault_category: string | null;
  fault_code: string | null;
  cooldown_until: number | null;
  park_signature: string | null;
  parked_at: number | null;
  consecutive_parks: number;
  successful_runs_since_cleanup: number;
  last_cleanup_attempt_at: string | null;
  last_cleanup_completed_at: string | null;
  initial_cleanup_pending: number;
  baseline_maintenance_version: number;
  baseline_checked_version: number;
  baseline_memory_id: string | null;
  baseline_binding_version: number | null;
  baseline_root_fingerprint: string | null;
  baseline_checked_at: string | null;
  baseline_next_check_at: number | null;
  baseline_status: EngramBaselineMaintenanceStatus | null;
  baseline_code: string | null;
  baseline_reason: string | null;
  held_back_notes_json: string | null;
  sleep_disabled_by_fault: number;
  migrated_at: string;
  updated_at: string;
};

type QueueRow = {
  id: string;
  slug: string;
  trigger_kind: EngramTriggerKind;
  reason: EngramQueueReason;
  priority: number;
  status: "queued" | "launching" | "running";
  queued_at: number;
  not_before_at: number;
  started_at: number | null;
  session_key: string | null;
  agent_run_id: string | null;
  target_binding_json: string | null;
  pending_snapshot_json: string;
  last_error: string | null;
  attempts: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  last_checkpoint_at: number | null;
  next_health_check_at: number | null;
  health_check_deadline: number | null;
  updated_at: number;
};

type RunRow = {
  id: string;
  queue_id: string | null;
  slug: string;
  trigger_kind: EngramTriggerKind;
  reason: EngramQueueReason;
  status: EngramRunStatus;
  queued_at: number;
  started_at: number;
  finished_at: number | null;
  session_key: string;
  agent_run_id: string | null;
  target_binding_json: string | null;
  pending_before: number;
  pending_after: number | null;
  summary_json: string | null;
  error: string | null;
  failure_scope: EngramFailureScope | null;
  failure_permanence: EngramFailurePermanence | null;
  failure_category: string | null;
  failure_code: string | null;
  inbox_items_admitted_json: string;
  inbox_items_cleared_json: string | null;
  inbox_items_remaining_json: string | null;
  organize_once_items_admitted_json: string;
  organize_once_items_cleared_json: string | null;
  cleanup_pending_before: number;
  cleanup_pending_after: number | null;
  cleanup_completed: number | null;
  history_aggregated: number;
};

type RunHistoryDailyRow = {
  day: string;
  run_count: number;
  inbox_items_admitted: number;
  inbox_items_cleared: number;
  total_duration_ms: number;
  max_duration_ms: number;
  completed_runs: number;
  partial_runs: number;
  faulted_runs: number;
  failed_runs: number;
  timed_out_runs: number;
  cancelled_runs: number;
  latest_finished_at: number;
};

export const ENGRAM_CIRCUIT_FAILURE_LIMIT = 7;
export const ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/**
 * Distinct Memory Spaces parked with the same failure signature inside the
 * window that make the fault systemic: the first Space plus three others
 * (old tracker #775). The fourth pauses sleep everywhere through the ordinary
 * global episode, which is what stops a shared fault spending model budget on
 * every Space in turn.
 */
export const ENGRAM_SYSTEMIC_FAILURE_SPACE_LIMIT = 4;
/**
 * The budget net under that rule: this many distinct Memory Spaces parked
 * inside the window, whatever their signatures, also pause sleep everywhere.
 * A model can describe one shared fault with a different code on every run,
 * and then no single signature ever reaches the limit above.
 */
export const ENGRAM_SYSTEMIC_ANY_FAILURE_SPACE_LIMIT = 6;
/**
 * How far back a park still counts. Two days, not one: that is the default
 * sleep interval (`ENGRAM_DEFAULT_THRESHOLD_MINUTES`), so every Space with
 * work gets its turn inside one window. A shorter window lets a shared fault
 * walk through a tenant whose Spaces sleep every other day without ever
 * holding four failures at once; failures spread across a week never add up.
 */
export const ENGRAM_SYSTEMIC_FAILURE_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;
/** The longest a repeatedly parked Space waits between attempts. */
export const ENGRAM_MEMORY_PARK_MAX_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A Space's cooldown for its Nth park in a row: a day, then doubling to a
 * week. A Space that keeps failing on its own therefore costs at most one
 * failing pass a week, and every park still tells the operator.
 */
export function engramMemoryParkCooldownMs(consecutiveParks: number): number {
  const exponent = Math.max(0, Math.min(Math.trunc(consecutiveParks) - 1, 16));
  return Math.min(ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS * 2 ** exponent, ENGRAM_MEMORY_PARK_MAX_COOLDOWN_MS);
}

/**
 * Short per-Space retry backoff for pre-run launch refusals (T-1211): parks
 * 1..4 retry at 5m -> 10m -> 20m -> 30m (burning zero model budget while still
 * feeding the 4-Space systemic counter), then fall back to the standard
 * 1d -> 7d backoff (`engramMemoryParkCooldownMs`) so a persistent single-Space
 * refusal cannot flood notices every 30 minutes forever.
 */
export const ENGRAM_PRE_RUN_RETRY_BASE_COOLDOWN_MS = 5 * 60 * 1000;
export const ENGRAM_PRE_RUN_RETRY_MAX_COOLDOWN_MS = 30 * 60 * 1000;
export const ENGRAM_PRE_RUN_SHORT_RETRY_LIMIT = 4;

export function engramMemoryPreRunRetryCooldownMs(consecutiveParks: number): number {
  const count = Math.trunc(consecutiveParks);
  if (count > ENGRAM_PRE_RUN_SHORT_RETRY_LIMIT) {
    return engramMemoryParkCooldownMs(count - ENGRAM_PRE_RUN_SHORT_RETRY_LIMIT);
  }
  const exponent = Math.max(0, Math.min(count - 1, 16));
  return Math.min(ENGRAM_PRE_RUN_RETRY_BASE_COOLDOWN_MS * 2 ** exponent, ENGRAM_PRE_RUN_RETRY_MAX_COOLDOWN_MS);
}

export type EngramMemoryParkCooldownProfile = "standard" | "short";
export const ENGRAM_HEALTH_CHECK_INTERVAL_MINUTES = 10;
export const ENGRAM_HEALTH_REPLY_MINUTES = 5;
const MINUTE_MS = 60_000;

type EngramCoordinatorSettingsPatch = Partial<
  Omit<
    EngramCoordinatorSettings,
    | "updatedAt"
    | "cooldownUntil"
    | "consecutiveFailures"
    | "lastFailureAt"
    | "lastFailureReason"
    | "circuitDisabledAt"
    | "circuitDisabledReason"
    | "probationAfterAt"
  >
>;

function nowIso(): string {
  return new Date().toISOString();
}

function parseJsonObject(value: string | null): Record<string, unknown> | null {
  if (!value) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseStringArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function inboxItemFromPendingKey(key: string): string | null {
  if (key.startsWith("inbox:")) {
    return key.slice("inbox:".length) || null;
  }
  if (key.startsWith("inbox/")) {
    return key.slice("inbox/".length) || null;
  }
  return null;
}

function organizeOnceItemFromPendingKey(key: string): string | null {
  const match = /^zone:[^:]+:(.+)$/.exec(key);
  return match?.[1] || null;
}

function pendingItems(keys: readonly string[], itemFromKey: (key: string) => string | null): string[] {
  return keys.flatMap((key) => {
    const item = itemFromKey(key);
    return item === null ? [] : [item];
  });
}

function clearedPendingItems(
  admittedKeys: readonly string[],
  pendingAfterKeys: readonly string[],
  itemFromKey: (key: string) => string | null,
): string[] {
  const pendingAfter = new Set(pendingAfterKeys);
  return admittedKeys.flatMap((key) => {
    if (pendingAfter.has(key)) {
      return [];
    }
    const item = itemFromKey(key);
    return item === null ? [] : [item];
  });
}

function remainingPendingItems(
  admittedKeys: readonly string[],
  pendingAfterKeys: readonly string[],
  itemFromKey: (key: string) => string | null,
): string[] {
  const pendingAfter = new Set(pendingAfterKeys);
  return admittedKeys.flatMap((key) => {
    if (!pendingAfter.has(key)) {
      return [];
    }
    const item = itemFromKey(key);
    return item === null ? [] : [item];
  });
}

function parseTargetBinding(value: string | null): EngramTargetBinding | null {
  const parsed = parseJsonObject(value);
  if (!parsed) {
    return null;
  }
  const memoryId = typeof parsed.memoryId === "string" ? parsed.memoryId.trim() : "";
  const rootFingerprint = typeof parsed.rootFingerprint === "string" ? parsed.rootFingerprint.trim() : "";
  const workspaceId = typeof parsed.workspaceId === "string" ? parsed.workspaceId.trim() : "";
  const bindingVersion = parsed.bindingVersion;
  const basePath = parsed.basePath;
  const nullableString = (value: unknown): string | null | undefined => {
    if (value === undefined || value === null) {
      return null;
    }
    if (typeof value !== "string") {
      return undefined;
    }
    const normalized = value.trim();
    return normalized || undefined;
  };
  const foldSourceId = nullableString(parsed.foldSourceId);
  const foldProjectSlug = nullableString(parsed.foldProjectSlug);
  const foldProjectId = nullableString(parsed.foldProjectId);
  const foldEndpointUrl = nullableString(parsed.foldEndpointUrl);
  const layout = parsed.layout;
  const indexedRoot = typeof parsed.indexedRoot === "string" ? parsed.indexedRoot.trim() : "";
  const zoneRootsExplicit = parsed.zoneRootsExplicit;
  const rawExcludedRoots = parsed.excludedRoots;
  const rawZones = parsed.zones;
  const validRelativePath = (value: string, allowDot = false) => {
    if (allowDot && value === ".") {
      return true;
    }
    return (
      !!value &&
      !value.startsWith("/") &&
      !/^[A-Za-z]:/.test(value) &&
      !value.includes("\\") &&
      value.split("/").every((segment) => !!segment && segment !== "." && segment !== "..")
    );
  };
  // Bindings written before nested-root freezing remain readable for run
  // history. New serialisation always persists the explicit empty array.
  const excludedRoots =
    rawExcludedRoots === undefined
      ? []
      : Array.isArray(rawExcludedRoots)
        ? rawExcludedRoots.flatMap((raw) => {
            const root = typeof raw === "string" ? raw.trim() : "";
            return validRelativePath(root) ? [root] : [];
          })
        : [];
  const zones = Array.isArray(rawZones)
    ? rawZones.flatMap((raw) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return [];
        }
        const zone = raw as Record<string, unknown>;
        const path = typeof zone.path === "string" ? zone.path.trim() : "";
        const policy = zone.policy;
        return validRelativePath(path) && ["curated", "organize-once", "sharded", "untouched"].includes(String(policy))
          ? [{ path, policy: policy as EngramTargetBinding["zones"][number]["policy"] }]
          : [];
      })
    : [];
  if (
    !memoryId ||
    !rootFingerprint ||
    !workspaceId ||
    !Number.isInteger(bindingVersion) ||
    (bindingVersion as number) < 1 ||
    (basePath !== null && typeof basePath !== "string") ||
    foldSourceId === undefined ||
    foldProjectSlug === undefined ||
    foldProjectId === undefined ||
    foldEndpointUrl === undefined ||
    (layout !== "legacy" && layout !== "two-zone") ||
    !validRelativePath(indexedRoot, true) ||
    (zoneRootsExplicit !== undefined && typeof zoneRootsExplicit !== "boolean") ||
    excludedRoots.length !==
      (Array.isArray(rawExcludedRoots) ? rawExcludedRoots.length : rawExcludedRoots === undefined ? 0 : -1) ||
    new Set(excludedRoots.map((root) => (process.platform === "win32" ? root.toLowerCase() : root))).size !==
      excludedRoots.length ||
    zones.length !== (Array.isArray(rawZones) ? rawZones.length : -1)
  ) {
    throw new Error("engram_target_binding_invalid");
  }
  return {
    memoryId,
    bindingVersion: bindingVersion as number,
    rootFingerprint,
    workspaceId,
    basePath,
    foldSourceId,
    foldProjectSlug,
    foldProjectId,
    foldEndpointUrl,
    layout,
    indexedRoot,
    excludedRoots,
    ...(zoneRootsExplicit === undefined ? {} : { zoneRootsExplicit }),
    zones,
  };
}

function serializeTargetBinding(binding: EngramTargetBinding): string {
  const parsed = parseTargetBinding(JSON.stringify(binding));
  if (!parsed) {
    throw new Error("engram_target_binding_required");
  }
  return JSON.stringify(parsed);
}

function coordinatorSettingsFromRow(row: CoordinatorSettingsRow): EngramCoordinatorSettings {
  return {
    enabled: row.enabled === 1,
    operatorPaused: row.operator_paused === 1,
    maxConcurrent: row.max_concurrent,
    scanIntervalSeconds: row.scan_interval_seconds,
    minStartIntervalMinutes: row.min_start_interval_minutes,
    healthCheckIntervalMinutes: row.health_check_interval_minutes,
    healthReplyMinutes: row.health_reply_minutes,
    pauseOnResourcePressure: row.pause_on_resource_pressure === 1,
    pauseOnLowCapacity: row.pause_on_low_capacity === 1,
    capacityReservePercent: row.capacity_reserve_percent,
    cooldownUntil: row.cooldown_until,
    consecutiveFailures: row.consecutive_failures,
    lastFailureAt: row.last_failure_at,
    lastFailureReason: row.last_failure_reason,
    circuitDisabledAt: row.circuit_disabled_at,
    circuitDisabledReason: row.circuit_disabled_reason,
    probationAfterAt: row.probation_after_at,
    updatedAt: row.updated_at,
  };
}

function parseHeldBackNotes(value: string | null | undefined): EngramHeldBackNote[] {
  if (!value) {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const notes: EngramHeldBackNote[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        continue;
      }
      const record = entry as Record<string, unknown>;
      if (
        typeof record.name === "string" &&
        record.name.trim() &&
        typeof record.path === "string" &&
        record.path.trim() &&
        typeof record.reason === "string" &&
        record.reason.trim() &&
        typeof record.heldAt === "string" &&
        record.heldAt.trim()
      ) {
        notes.push({
          name: record.name.trim(),
          path: record.path.trim(),
          reason: record.reason.trim(),
          heldAt: record.heldAt.trim(),
        });
      }
    }
    return notes;
  } catch {
    return [];
  }
}

function mergeHeldBackNotes(
  existing: readonly EngramHeldBackNote[],
  incoming: readonly EngramHeldBackNote[],
): EngramHeldBackNote[] {
  const byPath = new Map<string, EngramHeldBackNote>();
  for (const note of existing) {
    byPath.set(note.path, note);
  }
  for (const note of incoming) {
    byPath.set(note.path, note);
  }
  return [...byPath.values()];
}

function memorySettingsFromRow(row: MemorySettingsRow): EngramMemorySettings {
  return {
    slug: row.slug,
    title: row.title,
    sleepEnabled: row.sleep_enabled === 1,
    thresholdFiles: row.threshold_files,
    thresholdMinutes: row.threshold_minutes,
    discoveredAt: row.discovered_at,
    lastSleepAt: row.last_sleep_at,
    lastStartedAt: row.last_started_at,
    faultAt: row.fault_at,
    faultReason: row.fault_reason,
    faultScope: row.fault_scope,
    faultPermanence: row.fault_permanence,
    faultCategory: row.fault_category,
    faultCode: row.fault_code,
    cooldownUntil: row.cooldown_until,
    parkSignature: row.park_signature,
    parkedAt: row.parked_at,
    consecutiveParks: row.consecutive_parks,
    successfulRunsSinceCleanup: row.successful_runs_since_cleanup,
    lastCleanupAttemptAt: row.last_cleanup_attempt_at,
    lastCleanupCompletedAt: row.last_cleanup_completed_at,
    initialCleanupPending: row.initial_cleanup_pending === 1,
    baselineMaintenanceVersion: row.baseline_maintenance_version,
    baselineCheckedVersion: row.baseline_checked_version,
    baselineMemoryId: row.baseline_memory_id,
    baselineBindingVersion: row.baseline_binding_version,
    baselineRootFingerprint: row.baseline_root_fingerprint,
    baselineCheckedAt: row.baseline_checked_at,
    baselineNextCheckAt: row.baseline_next_check_at,
    baselineStatus: row.baseline_status,
    baselineCode: row.baseline_code,
    baselineReason: row.baseline_reason,
    heldBackNotes: parseHeldBackNotes(row.held_back_notes_json),
    sleepDisabledByFault: row.sleep_disabled_by_fault === 1,
    migratedAt: row.migrated_at,
    updatedAt: row.updated_at,
  };
}

function queueFromRow(row: QueueRow): EngramQueueItem {
  return {
    id: row.id,
    slug: row.slug,
    triggerKind: row.trigger_kind,
    reason: row.reason,
    priority: row.priority,
    status: row.status,
    queuedAt: row.queued_at,
    notBeforeAt: row.not_before_at,
    startedAt: row.started_at,
    sessionKey: row.session_key,
    agentRunId: row.agent_run_id,
    targetBinding: parseTargetBinding(row.target_binding_json),
    pendingSnapshot: parseStringArray(row.pending_snapshot_json),
    lastError: row.last_error,
    attempts: row.attempts,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    lastCheckpointAt: row.last_checkpoint_at,
    nextHealthCheckAt: row.next_health_check_at,
    healthCheckDeadline: row.health_check_deadline,
    updatedAt: row.updated_at,
  };
}

function runFromRow(row: RunRow): EngramRun {
  return {
    id: row.id,
    queueId: row.queue_id,
    slug: row.slug,
    triggerKind: row.trigger_kind,
    reason: row.reason,
    status: row.status,
    queuedAt: row.queued_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.finished_at === null ? null : Math.max(0, row.finished_at - row.started_at),
    sessionKey: row.session_key,
    agentRunId: row.agent_run_id,
    targetBinding: parseTargetBinding(row.target_binding_json),
    pendingBefore: row.pending_before,
    pendingAfter: row.pending_after,
    inboxItemsAdmitted: parseStringArray(row.inbox_items_admitted_json),
    inboxItemsCleared: row.inbox_items_cleared_json === null ? null : parseStringArray(row.inbox_items_cleared_json),
    inboxItemsRemaining:
      row.inbox_items_remaining_json === null ? null : parseStringArray(row.inbox_items_remaining_json),
    organizeOnceItemsAdmitted: parseStringArray(row.organize_once_items_admitted_json),
    organizeOnceItemsCleared:
      row.organize_once_items_cleared_json === null ? null : parseStringArray(row.organize_once_items_cleared_json),
    cleanupPendingBefore: row.cleanup_pending_before === 1,
    cleanupPendingAfter: row.cleanup_pending_after === null ? null : row.cleanup_pending_after === 1,
    cleanupCompleted: row.cleanup_completed === null ? null : row.cleanup_completed === 1,
    summary: parseJsonObject(row.summary_json),
    error: row.error,
    failureScope: row.failure_scope,
    failurePermanence: row.failure_permanence,
    failureCategory: row.failure_category,
    failureCode: row.failure_code,
  };
}

function runHistoryDailyFromRow(row: RunHistoryDailyRow): EngramRunDailySummary {
  return {
    date: row.day,
    runs: row.run_count,
    inboxItemsAdmitted: row.inbox_items_admitted,
    inboxItemsCleared: row.inbox_items_cleared,
    totalDurationMs: row.total_duration_ms,
    averageDurationMs: row.run_count === 0 ? 0 : Math.round(row.total_duration_ms / row.run_count),
    maxDurationMs: row.max_duration_ms,
    terminalStatusCounts: {
      completed: row.completed_runs,
      partial: row.partial_runs,
      faulted: row.faulted_runs,
      failed: row.failed_runs,
      timed_out: row.timed_out_runs,
      cancelled: row.cancelled_runs,
    },
    latestFinishedAt: row.latest_finished_at,
  };
}

function recordTerminalEngramRunHistoryInTransaction(runId: string, db: DatabaseSync): void {
  const row = db
    .prepare(
      `SELECT * FROM engram_runs
        WHERE id = ? AND status <> 'running' AND finished_at IS NOT NULL
          AND history_aggregated = 0`,
    )
    .get(runId) as RunRow | undefined;
  if (!row || row.finished_at === null) {
    return;
  }

  const durationMs = Math.max(0, row.finished_at - row.started_at);
  const inboxItemsAdmitted = parseStringArray(row.inbox_items_admitted_json).length;
  const inboxItemsCleared =
    row.inbox_items_cleared_json === null ? 0 : parseStringArray(row.inbox_items_cleared_json).length;
  const statusCounts = Object.fromEntries(
    (["completed", "partial", "faulted", "failed", "timed_out", "cancelled"] as const).map((status) => [
      status,
      row.status === status ? 1 : 0,
    ]),
  ) as Record<EngramRunTerminalStatus, number>;
  const day = new Date(row.finished_at).toISOString().slice(0, 10);

  db.prepare(
    `INSERT INTO engram_run_history_daily
       (slug, day, run_count, inbox_items_admitted, inbox_items_cleared,
        total_duration_ms, max_duration_ms, completed_runs, partial_runs,
        faulted_runs, failed_runs, timed_out_runs, cancelled_runs, latest_finished_at)
     VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(slug, day) DO UPDATE SET
       run_count = engram_run_history_daily.run_count + 1,
       inbox_items_admitted = engram_run_history_daily.inbox_items_admitted + excluded.inbox_items_admitted,
       inbox_items_cleared = engram_run_history_daily.inbox_items_cleared + excluded.inbox_items_cleared,
       total_duration_ms = engram_run_history_daily.total_duration_ms + excluded.total_duration_ms,
       max_duration_ms = max(engram_run_history_daily.max_duration_ms, excluded.max_duration_ms),
       completed_runs = engram_run_history_daily.completed_runs + excluded.completed_runs,
       partial_runs = engram_run_history_daily.partial_runs + excluded.partial_runs,
       faulted_runs = engram_run_history_daily.faulted_runs + excluded.faulted_runs,
       failed_runs = engram_run_history_daily.failed_runs + excluded.failed_runs,
       timed_out_runs = engram_run_history_daily.timed_out_runs + excluded.timed_out_runs,
       cancelled_runs = engram_run_history_daily.cancelled_runs + excluded.cancelled_runs,
       latest_finished_at = max(engram_run_history_daily.latest_finished_at, excluded.latest_finished_at)`,
  ).run(
    row.slug,
    day,
    inboxItemsAdmitted,
    inboxItemsCleared,
    durationMs,
    durationMs,
    statusCounts.completed,
    statusCounts.partial,
    statusCounts.faulted,
    statusCounts.failed,
    statusCounts.timed_out,
    statusCounts.cancelled,
    row.finished_at,
  );
  const marked = db
    .prepare("UPDATE engram_runs SET history_aggregated = 1 WHERE id = ? AND history_aggregated = 0")
    .run(row.id);
  if (Number(marked.changes) !== 1) {
    throw new Error("engram_run_history_settlement_lost");
  }

  db.prepare(
    `DELETE FROM engram_runs
      WHERE id IN (
        SELECT id
          FROM engram_runs
         WHERE slug = ? AND status <> 'running'
         ORDER BY finished_at DESC, started_at DESC, id DESC
         LIMIT -1 OFFSET ?
      )`,
  ).run(row.slug, ENGRAM_RUN_DETAIL_HISTORY_LIMIT);
  db.prepare(
    `DELETE FROM engram_run_history_daily
      WHERE slug = ? AND day IN (
        SELECT day
          FROM engram_run_history_daily
         WHERE slug = ?
         ORDER BY day DESC
         LIMIT -1 OFFSET ?
      )`,
  ).run(row.slug, row.slug, ENGRAM_RUN_DAILY_HISTORY_LIMIT);
}

function positiveInteger(value: number, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name}_out_of_range`);
  }
  return value;
}

function pageBounds(params: { limit?: number; offset?: number }): {
  limit: number;
  offset: number;
} {
  const rawLimit = params.limit ?? 50;
  const rawOffset = params.offset ?? 0;
  if (!Number.isFinite(rawLimit) || !Number.isFinite(rawOffset)) {
    throw new Error("engram_page_out_of_range");
  }
  return {
    limit: Math.max(1, Math.min(200, Math.trunc(rawLimit))),
    offset: Math.max(0, Math.trunc(rawOffset)),
  };
}

function requireNonEmpty(value: string, name: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`${name}_required`);
  }
  return normalized;
}

function requireTimestamp(value: number, name: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`${name}_out_of_range`);
  }
  const timestamp = Math.trunc(value);
  if (timestamp < 0 || !Number.isSafeInteger(timestamp)) {
    throw new Error(`${name}_out_of_range`);
  }
  return timestamp;
}

function requireFutureLease(leaseExpiresAt: number, now: number): number {
  if (!Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= now) {
    throw new Error("engram_lease_expired");
  }
  return Math.trunc(leaseExpiresAt);
}

function rollback(db: DatabaseSync, error: unknown): never {
  try {
    db.exec("ROLLBACK");
  } catch {
    // Preserve the original transaction error.
  }
  throw error;
}

export function getEngramCoordinatorSettings(db: DatabaseSync = getPlayerOneDb()): EngramCoordinatorSettings {
  const row = db.prepare("SELECT * FROM engram_coordinator_settings WHERE id = 1").get() as
    | CoordinatorSettingsRow
    | undefined;
  if (!row) {
    throw new Error("engram_coordinator_settings_missing");
  }
  return coordinatorSettingsFromRow(row);
}

export function updateEngramCoordinatorSettings(
  patch: EngramCoordinatorSettingsPatch,
  db: DatabaseSync = getPlayerOneDb(),
): EngramCoordinatorSettings {
  const current = getEngramCoordinatorSettings(db);
  if (patch.enabled === true && current.circuitDisabledAt !== null) {
    throw new Error("engram_circuit_reenable_required");
  }
  if (
    patch.healthCheckIntervalMinutes !== undefined &&
    patch.healthCheckIntervalMinutes !== ENGRAM_HEALTH_CHECK_INTERVAL_MINUTES
  ) {
    throw new Error("engram_health_check_interval_fixed");
  }
  if (patch.healthReplyMinutes !== undefined && patch.healthReplyMinutes !== ENGRAM_HEALTH_REPLY_MINUTES) {
    throw new Error("engram_health_reply_window_fixed");
  }
  const next = {
    ...current,
    ...patch,
    maxConcurrent: positiveInteger(patch.maxConcurrent ?? current.maxConcurrent, "max_concurrent", 1, 8),
    scanIntervalSeconds: positiveInteger(
      patch.scanIntervalSeconds ?? current.scanIntervalSeconds,
      "scan_interval_seconds",
      10,
      3600,
    ),
    minStartIntervalMinutes: positiveInteger(
      patch.minStartIntervalMinutes ?? current.minStartIntervalMinutes,
      "min_start_interval_minutes",
      60,
      10080,
    ),
    healthCheckIntervalMinutes: ENGRAM_HEALTH_CHECK_INTERVAL_MINUTES,
    healthReplyMinutes: ENGRAM_HEALTH_REPLY_MINUTES,
    capacityReservePercent: positiveInteger(
      patch.capacityReservePercent ?? current.capacityReservePercent,
      "capacity_reserve_percent",
      0,
      100,
    ),
    updatedAt: nowIso(),
  };
  db.exec("BEGIN IMMEDIATE");
  try {
    const updated = db
      .prepare(
        `UPDATE engram_coordinator_settings
          SET enabled = ?, operator_paused = ?, max_concurrent = ?, scan_interval_seconds = ?,
              min_start_interval_minutes = ?, health_check_interval_minutes = ?,
              health_reply_minutes = ?,
              pause_on_resource_pressure = ?, pause_on_low_capacity = ?,
              capacity_reserve_percent = ?, updated_at = ?
        WHERE id = 1`,
      )
      .run(
        next.enabled ? 1 : 0,
        next.operatorPaused ? 1 : 0,
        next.maxConcurrent,
        next.scanIntervalSeconds,
        next.minStartIntervalMinutes,
        next.healthCheckIntervalMinutes,
        next.healthReplyMinutes,
        next.pauseOnResourcePressure ? 1 : 0,
        next.pauseOnLowCapacity ? 1 : 0,
        next.capacityReservePercent,
        next.updatedAt,
      );
    if (Number(updated.changes) !== 1) {
      throw new Error("engram_coordinator_settings_missing");
    }

    if (next.minStartIntervalMinutes !== current.minStartIntervalMinutes) {
      const queued = db
        .prepare(
          `SELECT queue.id, queue.queued_at, memory.last_started_at
           FROM engram_queue AS queue
           INNER JOIN engram_memory_settings AS memory ON memory.slug = queue.slug
          WHERE queue.status = 'queued'`,
        )
        .all() as Array<{ id: string; queued_at: number; last_started_at: string | null }>;
      const retime = db.prepare(
        "UPDATE engram_queue SET not_before_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'",
      );
      const updatedAt = Date.parse(next.updatedAt);
      for (const item of queued) {
        const lastStartedAt = item.last_started_at ? Date.parse(item.last_started_at) : Number.NaN;
        const notBeforeAt = Math.max(
          item.queued_at,
          Number.isFinite(lastStartedAt) ? lastStartedAt + next.minStartIntervalMinutes * MINUTE_MS : item.queued_at,
        );
        retime.run(notBeforeAt, updatedAt, item.id);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return getEngramCoordinatorSettings(db);
}

function recordEngramSuspiciousFailureInTransaction(
  params: { reason: string; now?: number; cooldownMs?: number },
  db: DatabaseSync,
): { settings: EngramCoordinatorSettings; circuitTripped: boolean } {
  const now = requireTimestamp(params.now ?? Date.now(), "now");
  const reason = requireNonEmpty(params.reason, "failure_reason").slice(0, 1000);
  const cooldownMs = positiveInteger(
    params.cooldownMs ?? ENGRAM_CIRCUIT_DEFAULT_COOLDOWN_MS,
    "cooldown_ms",
    1,
    365 * 24 * 60 * 60 * 1000,
  );
  const updatedAt = new Date(now).toISOString();
  const current = getEngramCoordinatorSettings(db);
  const consecutiveFailures = current.consecutiveFailures + 1;
  const cooldownUntil = Math.max(current.cooldownUntil ?? 0, now + cooldownMs);
  const shouldDisable = consecutiveFailures >= ENGRAM_CIRCUIT_FAILURE_LIMIT;
  const circuitTripped = shouldDisable && current.circuitDisabledAt === null;
  const updated = db
    .prepare(
      `UPDATE engram_coordinator_settings
            SET enabled = CASE WHEN ? = 1 THEN 0 ELSE enabled END,
                cooldown_until = ?, consecutive_failures = ?,
                last_failure_at = ?, last_failure_reason = ?,
                circuit_disabled_at = CASE WHEN ? = 1 THEN COALESCE(circuit_disabled_at, ?) ELSE circuit_disabled_at END,
                circuit_disabled_reason = CASE WHEN ? = 1 THEN COALESCE(circuit_disabled_reason, ?) ELSE circuit_disabled_reason END,
                probation_after_at = ?, updated_at = ?
          WHERE id = 1`,
    )
    .run(
      shouldDisable ? 1 : 0,
      cooldownUntil,
      consecutiveFailures,
      now,
      reason,
      shouldDisable ? 1 : 0,
      now,
      shouldDisable ? 1 : 0,
      reason,
      cooldownUntil,
      updatedAt,
    );
  if (Number(updated.changes) !== 1) {
    throw new Error("engram_coordinator_settings_missing");
  }
  return { settings: getEngramCoordinatorSettings(db), circuitTripped };
}

export function recordEngramSuspiciousFailure(
  params: { reason: string; now?: number; cooldownMs?: number },
  db: DatabaseSync = getPlayerOneDb(),
): { settings: EngramCoordinatorSettings; circuitTripped: boolean } {
  let transition: { settings: EngramCoordinatorSettings; circuitTripped: boolean };
  db.exec("BEGIN IMMEDIATE");
  try {
    transition = recordEngramSuspiciousFailureInTransaction(params, db);
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return transition;
}

/**
 * Operator clears the safety cooldown: the next run may start now, as probation.
 *
 * Below the circuit limit this also resets the failure streak, because no other
 * operator control can. The streak previously only fell back to zero on a
 * probationary success, so an operator who fixed the cause and cleared the
 * cooldown was left with a permanent non-zero streak and a dashboard warning
 * they had no way to clear (seen live on mai at two failures).
 *
 * When the circuit IS disabled the streak survives on purpose: escaping a
 * safety lock has to go through `reenableEngramCircuit`, which is the explicit
 * "I have reviewed this" gate. Resetting here would let a cooldown clear walk
 * around it. The probation window is armed either way, so the next run is still
 * a lone probation check and a fresh failure re-arms the cooldown immediately.
 */
export function clearEngramCircuitCooldown(
  now = Date.now(),
  db: DatabaseSync = getPlayerOneDb(),
): EngramCoordinatorSettings {
  const clearedAt = requireTimestamp(now, "now");
  const updatedAt = new Date(clearedAt).toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    const updated = db
      .prepare(
        `UPDATE engram_coordinator_settings
            SET cooldown_until = NULL,
                consecutive_failures =
                  CASE WHEN circuit_disabled_at IS NULL THEN 0 ELSE consecutive_failures END,
                probation_after_at = ?, updated_at = ?
          WHERE id = 1`,
      )
      .run(clearedAt, updatedAt);
    if (Number(updated.changes) !== 1) {
      throw new Error("engram_coordinator_settings_missing");
    }
    // One operator gesture clears every pause the coordinator set: the global
    // cooldown and each Memory Space's own (#710). The clear is the operator
    // saying the cause is dealt with, so it also empties the systemic counter
    // and restarts each Space's park backoff (#775), just as it resets the
    // global streak below the lock.
    db.prepare(
      `UPDATE engram_memory_settings
          SET cooldown_until = NULL, park_signature = NULL, parked_at = NULL, consecutive_parks = 0,
              updated_at = ?
        WHERE cooldown_until IS NOT NULL OR park_signature IS NOT NULL OR consecutive_parks <> 0`,
    ).run(updatedAt);
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return getEngramCoordinatorSettings(db);
}

export function reenableEngramCircuit(
  now = Date.now(),
  db: DatabaseSync = getPlayerOneDb(),
): EngramCoordinatorSettings {
  const reenabledAt = requireTimestamp(now, "now");
  const updatedAt = new Date(reenabledAt).toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = getEngramCoordinatorSettings(db);
    if (current.circuitDisabledAt === null) {
      throw new Error("engram_circuit_not_disabled");
    }
    const updated = db
      .prepare(
        `UPDATE engram_coordinator_settings
            SET enabled = 1, cooldown_until = NULL, consecutive_failures = 0,
                circuit_disabled_at = NULL, circuit_disabled_reason = NULL,
                probation_after_at = ?, updated_at = ?
          WHERE id = 1 AND circuit_disabled_at IS NOT NULL`,
      )
      .run(reenabledAt, updatedAt);
    if (Number(updated.changes) !== 1) {
      throw new Error("engram_circuit_reenable_lost");
    }
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return getEngramCoordinatorSettings(db);
}

export function recordEngramProbationarySuccess(
  params: { runStartedAt: number; now?: number },
  db: DatabaseSync = getPlayerOneDb(),
): { settings: EngramCoordinatorSettings; accepted: boolean } {
  const now = requireTimestamp(params.now ?? Date.now(), "now");
  const runStartedAt = requireTimestamp(params.runStartedAt, "run_started_at");
  const updatedAt = new Date(now).toISOString();
  let accepted = false;
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = getEngramCoordinatorSettings(db);
    accepted =
      current.enabled &&
      current.circuitDisabledAt === null &&
      current.probationAfterAt !== null &&
      runStartedAt > current.probationAfterAt &&
      runStartedAt <= now &&
      (current.cooldownUntil === null || current.cooldownUntil <= now);
    if (accepted) {
      const updated = db
        .prepare(
          `UPDATE engram_coordinator_settings
              SET cooldown_until = NULL, consecutive_failures = 0,
                  probation_after_at = NULL, updated_at = ?
            WHERE id = 1 AND enabled = 1 AND circuit_disabled_at IS NULL
              AND consecutive_failures = ? AND probation_after_at = ?
              AND (cooldown_until IS NULL OR cooldown_until <= ?)`,
        )
        .run(updatedAt, current.consecutiveFailures, current.probationAfterAt, now);
      if (Number(updated.changes) !== 1) {
        throw new Error("engram_probation_settlement_lost");
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return { settings: getEngramCoordinatorSettings(db), accepted };
}

function syncEngramMemoryInventoryInTransaction(
  spaces: readonly EngramLegacyMemorySpace[],
  recordedAt: string,
  db: DatabaseSync,
): { inserted: number; updated: number } {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO engram_memory_settings
       (slug, title, sleep_enabled, threshold_files, threshold_minutes, discovered_at, last_sleep_at,
        last_started_at, fault_at, fault_reason, migrated_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateMetadata = db.prepare(
    `UPDATE engram_memory_settings
        SET title = ?, discovered_at = COALESCE(discovered_at, ?), updated_at = ?
      WHERE slug = ?
        AND (COALESCE(title, '') <> COALESCE(?, '')
          OR (discovered_at IS NULL AND ? IS NOT NULL))`,
  );
  let inserted = 0;
  let updated = 0;
  for (const space of spaces) {
    const slug = space.slug.trim();
    if (!slug) {
      continue;
    }
    const title = space.title?.trim() || null;
    const discoveredAt = space.createdAt?.trim() || null;
    const result = insert.run(
      slug,
      title,
      space.sleepEnabled ? 1 : 0,
      Math.max(1, Math.trunc(space.thresholdFiles)),
      Math.max(1, Math.trunc(space.thresholdMinutes)),
      discoveredAt,
      space.lastSleepAt ?? null,
      space.lastStartedAt ?? null,
      space.faultAt ?? null,
      space.faultReason ?? null,
      recordedAt,
      recordedAt,
    );
    if (Number(result.changes) > 0) {
      inserted += 1;
      continue;
    }
    const metadata = updateMetadata.run(title, discoveredAt, recordedAt, slug, title, discoveredAt);
    updated += Number(metadata.changes);
  }
  const slugs = [...new Set(spaces.map((space) => space.slug.trim()).filter(Boolean))];
  if (slugs.length === 0) {
    db.prepare("DELETE FROM engram_queue WHERE status = 'queued'").run();
  } else {
    const placeholders = slugs.map(() => "?").join(", ");
    db.prepare(
      `DELETE FROM engram_queue
        WHERE status = 'queued' AND slug NOT IN (${placeholders})`,
    ).run(...slugs);
  }
  // Missing registry entries are durable tombstones, not deletions. A
  // transient or partial inventory must never erase the one-hour start gate,
  // fault state or operator-owned schedule. Re-registration reuses this row.
  return { inserted, updated };
}

export function importLegacyEngramSettings(
  spaces: readonly EngramLegacyMemorySpace[],
  db: DatabaseSync = getPlayerOneDb(),
): { imported: number; discovered: number } {
  const importedAt = nowIso();
  let imported = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const previous = db.prepare("SELECT value FROM player_one_meta WHERE key = 'engram_settings_import_v1'").get() as
      | { value: string }
      | undefined;
    if (previous) {
      db.exec("COMMIT");
      return { imported: 0, discovered: spaces.length };
    }
    imported = syncEngramMemoryInventoryInTransaction(spaces, importedAt, db).inserted;
    db.prepare(
      `INSERT INTO player_one_meta (key, value) VALUES ('engram_settings_import_v1', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(importedAt);
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return { imported, discovered: spaces.length };
}

export function syncEngramMemoryInventory(
  spaces: readonly EngramLegacyMemorySpace[],
  db: DatabaseSync = getPlayerOneDb(),
): { inserted: number; updated: number; discovered: number } {
  const recordedAt = nowIso();
  let result = { inserted: 0, updated: 0 };
  db.exec("BEGIN IMMEDIATE");
  try {
    result = syncEngramMemoryInventoryInTransaction(spaces, recordedAt, db);
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return { ...result, discovered: spaces.length };
}

export function listEngramMemorySettings(db: DatabaseSync = getPlayerOneDb()): EngramMemorySettings[] {
  return (
    db.prepare("SELECT * FROM engram_memory_settings ORDER BY title COLLATE NOCASE, slug").all() as MemorySettingsRow[]
  ).map(memorySettingsFromRow);
}

export function listEngramMemorySettingsForSlugs(
  slugs: readonly string[],
  db: DatabaseSync = getPlayerOneDb(),
): EngramMemorySettings[] {
  const normalized = [...new Set(slugs.map((slug) => slug.trim()).filter(Boolean))];
  if (normalized.length === 0) {
    return [];
  }
  if (normalized.length > 200) {
    throw new Error("engram_slug_query_out_of_range");
  }
  const placeholders = normalized.map(() => "?").join(", ");
  return (
    db
      .prepare(`SELECT * FROM engram_memory_settings WHERE slug IN (${placeholders})`)
      .all(...normalized) as MemorySettingsRow[]
  ).map(memorySettingsFromRow);
}

/**
 * Add one newly registered Memory Space without reconciling absent rows. This
 * is used by exact read paths before the next authoritative inventory scan.
 */
export function discoverEngramMemorySettings(
  space: EngramLegacyMemorySpace,
  db: DatabaseSync = getPlayerOneDb(),
): EngramMemorySettings {
  const slug = requireNonEmpty(space.slug, "slug");
  const recordedAt = nowIso();
  const title = space.title?.trim() || null;
  const discoveredAt = space.createdAt?.trim() || null;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT OR IGNORE INTO engram_memory_settings
         (slug, title, sleep_enabled, threshold_files, threshold_minutes, discovered_at,
          last_sleep_at, last_started_at, fault_at, fault_reason, migrated_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      slug,
      title,
      space.sleepEnabled ? 1 : 0,
      Math.max(1, Math.trunc(space.thresholdFiles)),
      Math.max(1, Math.trunc(space.thresholdMinutes)),
      discoveredAt,
      space.lastSleepAt ?? null,
      space.lastStartedAt ?? null,
      space.faultAt ?? null,
      space.faultReason ?? null,
      recordedAt,
      recordedAt,
    );
    db.prepare(
      `UPDATE engram_memory_settings
          SET title = ?, discovered_at = COALESCE(discovered_at, ?), updated_at = ?
        WHERE slug = ?
          AND (COALESCE(title, '') <> COALESCE(?, '')
            OR (discovered_at IS NULL AND ? IS NOT NULL))`,
    ).run(title, discoveredAt, recordedAt, slug, title, discoveredAt);
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return getEngramMemorySettings(slug, db)!;
}

export function getEngramMemorySettings(
  slug: string,
  db: DatabaseSync = getPlayerOneDb(),
): EngramMemorySettings | null {
  const row = db.prepare("SELECT * FROM engram_memory_settings WHERE slug = ?").get(slug.trim()) as
    | MemorySettingsRow
    | undefined;
  return row ? memorySettingsFromRow(row) : null;
}

export function isEngramBaselineMaintenanceDue(params: {
  memory: EngramMemorySettings;
  space?: Pick<EngramLegacyMemorySpace, "memoryId" | "bindingVersion">;
  desiredVersion: number;
  now?: number;
}): boolean {
  const desiredVersion = Math.max(0, Math.trunc(params.desiredVersion));
  if (params.memory.baselineCheckedVersion < desiredVersion) {
    return true;
  }
  const memoryId = params.space?.memoryId?.trim();
  if (memoryId && params.memory.baselineMemoryId !== memoryId) {
    return true;
  }
  const bindingVersion = params.space?.bindingVersion;
  if (
    typeof bindingVersion === "number" &&
    Number.isSafeInteger(bindingVersion) &&
    params.memory.baselineBindingVersion !== bindingVersion
  ) {
    return true;
  }
  const nextCheckAt = params.memory.baselineNextCheckAt;
  return nextCheckAt === null || nextCheckAt <= (params.now ?? Date.now());
}

export function recordEngramBaselineMaintenance(
  params: {
    slug: string;
    checkedVersion: number;
    status: EngramBaselineMaintenanceStatus;
    identity?: {
      id?: string | null;
      bindingVersion?: number | null;
      rootFingerprint?: string | null;
    };
    code?: string | null;
    reason?: string | null;
    now?: number;
    recheckAfterMs?: number;
  },
  db: DatabaseSync = getPlayerOneDb(),
): EngramMemorySettings {
  const current = getEngramMemorySettings(requireNonEmpty(params.slug, "slug"), db);
  if (!current) {
    throw new Error("engram_memory_space_not_found");
  }
  const checkedVersion = positiveInteger(
    Math.max(0, Math.trunc(params.checkedVersion)),
    "baseline_checked_version",
    0,
    1_000_000,
  );
  const now = requireTimestamp(params.now ?? Date.now(), "baseline_checked_at");
  const recheckAfterMs = positiveInteger(
    Math.max(1, Math.trunc(params.recheckAfterMs ?? ENGRAM_BASELINE_MAINTENANCE_RECHECK_MS)),
    "baseline_recheck_after_ms",
    1,
    365 * 24 * 60 * 60 * 1_000,
  );
  const successful = params.status === "healthy" || params.status === "repaired";
  const checkedAt = new Date(now).toISOString();
  const memoryId = params.identity?.id?.trim() || current.baselineMemoryId;
  const bindingVersion =
    typeof params.identity?.bindingVersion === "number" && Number.isSafeInteger(params.identity.bindingVersion)
      ? params.identity.bindingVersion
      : current.baselineBindingVersion;
  const rootFingerprint = params.identity?.rootFingerprint?.trim() || current.baselineRootFingerprint;
  const code = params.code?.trim().slice(0, 200) || null;
  const reason = params.reason?.trim().slice(0, 1_000) || null;
  db.prepare(
    `UPDATE engram_memory_settings
        SET baseline_maintenance_version = ?,
            baseline_checked_version = ?,
            baseline_memory_id = ?,
            baseline_binding_version = ?,
            baseline_root_fingerprint = ?,
            baseline_checked_at = ?,
            baseline_next_check_at = ?,
            baseline_status = ?,
            baseline_code = ?,
            baseline_reason = ?,
            updated_at = ?
      WHERE slug = ?`,
  ).run(
    successful ? checkedVersion : current.baselineMaintenanceVersion,
    checkedVersion,
    memoryId,
    bindingVersion,
    rootFingerprint,
    checkedAt,
    now + recheckAfterMs,
    params.status,
    code,
    reason,
    checkedAt,
    current.slug,
  );
  return getEngramMemorySettings(current.slug, db)!;
}

export function updateEngramMemorySettings(
  slug: string,
  patch: Partial<Pick<EngramMemorySettings, "sleepEnabled" | "thresholdFiles" | "thresholdMinutes">>,
  db: DatabaseSync = getPlayerOneDb(),
): EngramMemorySettings {
  const current = getEngramMemorySettings(slug, db);
  if (!current) {
    throw new Error("engram_memory_space_not_found");
  }
  const thresholdFiles = positiveInteger(
    patch.thresholdFiles ?? current.thresholdFiles,
    "threshold_files",
    1,
    1_000_000,
  );
  const thresholdMinutes = positiveInteger(
    patch.thresholdMinutes ?? current.thresholdMinutes,
    "threshold_minutes",
    1,
    5_256_000,
  );
  const sleepEnabled = patch.sleepEnabled ?? current.sleepEnabled;
  const sleepDisabledByFault = patch.sleepEnabled !== undefined ? false : current.sleepDisabledByFault;
  const baselineNextCheckAt = sleepEnabled && !current.sleepEnabled ? null : current.baselineNextCheckAt;
  const updatedAt = nowIso();
  db.prepare(
    `UPDATE engram_memory_settings
        SET sleep_enabled = ?, sleep_disabled_by_fault = ?, threshold_files = ?, threshold_minutes = ?,
            baseline_next_check_at = ?, updated_at = ?
      WHERE slug = ?`,
  ).run(
    sleepEnabled ? 1 : 0,
    sleepDisabledByFault ? 1 : 0,
    thresholdFiles,
    thresholdMinutes,
    baselineNextCheckAt,
    updatedAt,
    current.slug,
  );
  return getEngramMemorySettings(current.slug, db)!;
}

export function disableEngramMemoryAfterScanFailure(
  params: {
    slug: string;
    failure: EngramFailureClassification;
    expectedQueueId?: string;
    now?: number;
  },
  db: DatabaseSync = getPlayerOneDb(),
): EngramMemorySettings | null {
  const slug = requireNonEmpty(params.slug, "slug");
  if (!isPermanentMemorySpaceFailure(params.failure)) {
    throw new Error("engram_memory_fault_not_permanent_local");
  }
  const reason = requireNonEmpty(params.failure.reason, "fault_reason").slice(0, 1000);
  const faultAt = requireTimestamp(params.now ?? Date.now(), "fault_at");
  const faultAtText = new Date(faultAt).toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    const queue = db.prepare("SELECT * FROM engram_queue WHERE slug = ?").get(slug) as QueueRow | undefined;
    if (params.expectedQueueId && queue?.id !== params.expectedQueueId) {
      db.exec("COMMIT");
      return null;
    }
    if (queue) {
      faultQueueRowInTransaction(queue, reason, "faulted", faultAt, db, true, params.failure);
    } else {
      const updated = db
        .prepare(
          `UPDATE engram_memory_settings
              SET sleep_enabled = 0, sleep_disabled_by_fault = 1, fault_at = ?, fault_reason = ?,
                  fault_scope = ?, fault_permanence = ?, fault_category = ?, fault_code = ?,
                  updated_at = ?
            WHERE slug = ?`,
        )
        .run(
          faultAtText,
          reason,
          params.failure.scope,
          params.failure.permanence,
          params.failure.category,
          params.failure.code,
          faultAtText,
          slug,
        );
      if (Number(updated.changes) !== 1) {
        throw new Error("engram_memory_space_not_found");
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return getEngramMemorySettings(slug, db)!;
}

export function formatEngramMemorySpaceCooldownMessage(
  memory: Pick<EngramMemorySettings, "slug" | "cooldownUntil" | "parkSignature" | "faultCategory" | "faultCode">,
): string {
  const until =
    memory.cooldownUntil !== null && Number.isFinite(memory.cooldownUntil)
      ? new Date(memory.cooldownUntil).toISOString()
      : null;
  const fault =
    memory.parkSignature?.trim() ||
    (memory.faultCategory?.trim() && memory.faultCode?.trim()
      ? `${memory.faultCategory.trim()}/${memory.faultCode.trim()}`
      : memory.faultCode?.trim() || null);
  const untilPart = until ? ` until ${until}` : "";
  const faultPart = fault ? ` after ${fault}` : "";
  return (
    `engram_memory_space_cooldown: Sleep for Memory Space ${JSON.stringify(memory.slug)} is paused` +
    `${untilPart}${faultPart}. Triggering sleep does not lift a per-Space cooldown; wait for the pause ` +
    "to expire or have the operator resume this Memory Space on the Dashboard or Engram Settings."
  );
}

export function enqueueEngram(
  params: {
    slug: string;
    triggerKind: EngramTriggerKind;
    reason: EngramQueueReason;
    priority: number;
    notBeforeAt?: number;
  },
  db: DatabaseSync = getPlayerOneDb(),
): EngramQueueItem {
  const slug = params.slug.trim();
  const memory = getEngramMemorySettings(slug, db);
  if (!memory) {
    throw new Error("engram_memory_space_not_found");
  }
  if (!memory.sleepEnabled) {
    throw new Error("engram_memory_space_sleep_disabled");
  }
  const queuedAt = Date.now();
  if (memory.cooldownUntil !== null && memory.cooldownUntil > queuedAt) {
    throw new Error(formatEngramMemorySpaceCooldownMessage(memory));
  }
  const id = randomUUID();
  db.prepare(
    `INSERT INTO engram_queue
       (id, slug, trigger_kind, reason, priority, status, queued_at, not_before_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)
     ON CONFLICT(slug) DO UPDATE SET
       trigger_kind = CASE WHEN engram_queue.status = 'queued' AND excluded.trigger_kind = 'manual' THEN 'manual' ELSE engram_queue.trigger_kind END,
       reason = CASE WHEN engram_queue.status = 'queued' AND excluded.trigger_kind = 'manual' THEN excluded.reason ELSE engram_queue.reason END,
       priority = CASE WHEN engram_queue.status = 'queued' THEN MAX(engram_queue.priority, excluded.priority) ELSE engram_queue.priority END,
       not_before_at = CASE WHEN engram_queue.status = 'queued' THEN MIN(engram_queue.not_before_at, excluded.not_before_at) ELSE engram_queue.not_before_at END,
       updated_at = CASE WHEN engram_queue.status = 'queued' THEN excluded.updated_at ELSE engram_queue.updated_at END`,
  ).run(
    id,
    slug,
    params.triggerKind,
    params.reason,
    Math.trunc(params.priority),
    queuedAt,
    params.notBeforeAt ?? queuedAt,
    queuedAt,
  );
  const row = db.prepare("SELECT * FROM engram_queue WHERE slug = ?").get(slug) as QueueRow;
  return queueFromRow(row);
}

export function listEngramQueue(
  params: { limit?: number; offset?: number } = {},
  db: DatabaseSync = getPlayerOneDb(),
): EngramPage<EngramQueueItem> {
  const { limit, offset } = pageBounds(params);
  const totalRow = db.prepare("SELECT COUNT(*) AS count FROM engram_queue").get() as {
    count: number;
  };
  const items = (
    db
      .prepare(
        `SELECT * FROM engram_queue
          ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'launching' THEN 1 ELSE 2 END,
                   priority DESC, queued_at, id
          LIMIT ? OFFSET ?`,
      )
      .all(limit, offset) as QueueRow[]
  ).map(queueFromRow);
  const total = totalRow.count;
  return { items, total, hasMore: offset + items.length < total, limit, offset };
}

export function listEngramQueueForSlugs(
  slugs: readonly string[],
  db: DatabaseSync = getPlayerOneDb(),
): EngramQueueItem[] {
  const normalized = [...new Set(slugs.map((slug) => slug.trim()).filter(Boolean))];
  if (normalized.length === 0) {
    return [];
  }
  if (normalized.length > 200) {
    throw new Error("engram_slug_query_out_of_range");
  }
  const placeholders = normalized.map(() => "?").join(", ");
  return (
    db.prepare(`SELECT * FROM engram_queue WHERE slug IN (${placeholders})`).all(...normalized) as QueueRow[]
  ).map(queueFromRow);
}

export function listActiveEngramQueueItems(db: DatabaseSync = getPlayerOneDb()): EngramQueueItem[] {
  return (
    db
      .prepare(
        `SELECT * FROM engram_queue
          WHERE status IN ('launching', 'running')
          ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, started_at, queued_at, id`,
      )
      .all() as QueueRow[]
  ).map(queueFromRow);
}

export function countActiveEngrams(db: DatabaseSync = getPlayerOneDb()): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM engram_queue WHERE status IN ('launching', 'running')")
    .get() as { count: number };
  return row.count;
}

/**
 * Whether any queued run is due now for a Memory Space that may sleep: the
 * rows `claimNextEngram` picks from, before capacity and the minimum start
 * interval. A coordinator with none has no start to admit, so it skips the
 * provider readiness and capacity checks a start needs (#13).
 */
export function hasDueEngramWork(now = Date.now(), db: DatabaseSync = getPlayerOneDb()): boolean {
  const at = requireTimestamp(now, "now");
  return (
    db
      .prepare(
        `SELECT 1 AS due
           FROM engram_queue AS q
          INNER JOIN engram_memory_settings AS memory ON memory.slug = q.slug
          WHERE q.status = 'queued' AND q.not_before_at <= ?
            AND memory.sleep_enabled = 1
            AND (memory.cooldown_until IS NULL OR memory.cooldown_until <= ?)
          LIMIT 1`,
      )
      .get(at, at) !== undefined
  );
}

export function claimNextEngram(
  maxConcurrent: number,
  leaseOwner: string,
  leaseMs: number,
  now = Date.now(),
  db: DatabaseSync = getPlayerOneDb(),
): EngramQueueItem | null {
  const requestedCapacity = positiveInteger(maxConcurrent, "max_concurrent", 1, 8);
  const owner = requireNonEmpty(leaseOwner, "lease_owner");
  const duration = positiveInteger(leaseMs, "lease_ms", 1, 604_800_000);
  const claimedAt = requireTimestamp(now, "now");
  db.exec("BEGIN IMMEDIATE");
  try {
    const coordinator = getEngramCoordinatorSettings(db);
    if (
      !coordinator.enabled ||
      coordinator.operatorPaused ||
      coordinator.circuitDisabledAt !== null ||
      (coordinator.cooldownUntil !== null && coordinator.cooldownUntil > claimedAt)
    ) {
      db.exec("COMMIT");
      return null;
    }
    // The caller's capacity decision may have gone stale while it awaited an
    // external capacity check. The transaction always reapplies current DB
    // settings, including the single-run probation boundary.
    const durableCapacity = Math.min(
      requestedCapacity,
      coordinator.maxConcurrent,
      coordinator.probationAfterAt !== null ? 1 : coordinator.maxConcurrent,
    );
    const active = db
      .prepare("SELECT COUNT(*) AS count FROM engram_queue WHERE status IN ('launching', 'running')")
      .get() as { count: number };
    if (active.count >= durableCapacity) {
      db.exec("COMMIT");
      return null;
    }
    const candidates = db
      .prepare(
        `SELECT q.*, memory.last_started_at AS memory_last_started_at
           FROM engram_queue AS q
          INNER JOIN engram_memory_settings AS memory ON memory.slug = q.slug
          WHERE q.status = 'queued' AND q.not_before_at <= ?
            AND memory.sleep_enabled = 1
            AND (memory.cooldown_until IS NULL OR memory.cooldown_until <= ?)
          ORDER BY q.priority DESC, q.queued_at, q.id`,
      )
      .all(claimedAt, claimedAt) as Array<QueueRow & { memory_last_started_at: string | null }>;
    const minimumStartIntervalMs = Math.max(60, coordinator.minStartIntervalMinutes) * MINUTE_MS;
    const row = candidates.find((candidate) => {
      if (candidate.memory_last_started_at === null) {
        return true;
      }
      const lastStartedAt = Date.parse(candidate.memory_last_started_at);
      return Number.isFinite(lastStartedAt) && lastStartedAt + minimumStartIntervalMs <= claimedAt;
    });
    if (!row) {
      db.exec("COMMIT");
      return null;
    }
    const claimed = db
      .prepare(
        `UPDATE engram_queue
            SET status = 'launching', last_error = NULL, attempts = attempts + 1,
                lease_owner = ?, lease_expires_at = ?, updated_at = ?
          WHERE id = ? AND status = 'queued'
            AND EXISTS (
              SELECT 1 FROM engram_memory_settings
              WHERE engram_memory_settings.slug = engram_queue.slug
                AND engram_memory_settings.sleep_enabled = 1
                AND (engram_memory_settings.cooldown_until IS NULL OR engram_memory_settings.cooldown_until <= ?)
            )`,
      )
      .run(owner, claimedAt + duration, claimedAt, row.id, claimedAt);
    if (claimed.changes !== 1) {
      db.exec("COMMIT");
      return null;
    }
    const refreshed = db.prepare("SELECT * FROM engram_queue WHERE id = ?").get(row.id) as QueueRow | undefined;
    if (!refreshed) {
      throw new Error("engram_claim_disappeared");
    }
    db.exec("COMMIT");
    return queueFromRow(refreshed);
  } catch (error) {
    rollback(db, error);
  }
}

export function releaseEngramClaim(
  queueId: string,
  leaseOwner: string,
  error: string,
  db: DatabaseSync = getPlayerOneDb(),
): boolean {
  const owner = requireNonEmpty(leaseOwner, "lease_owner");
  const now = Date.now();
  const result = db
    .prepare(
      `UPDATE engram_queue
        SET status = 'queued', last_error = ?, not_before_at = ?,
            started_at = NULL, session_key = NULL, agent_run_id = NULL,
            target_binding_json = NULL,
            pending_snapshot_json = '[]', lease_owner = NULL, lease_expires_at = NULL,
            updated_at = ?
      WHERE id = ? AND status = 'launching' AND lease_owner = ?`,
    )
    .run(error.slice(0, 1000), now + 30_000, now, queueId, owner);
  return Number(result.changes) === 1;
}

export function prepareEngramLaunch(
  params: {
    queueId: string;
    sessionKey: string;
    targetBinding: EngramTargetBinding;
    pendingSnapshot: string[];
    leaseOwner: string;
    leaseExpiresAt: number;
  },
  db: DatabaseSync = getPlayerOneDb(),
): EngramQueueItem {
  const now = Date.now();
  const owner = requireNonEmpty(params.leaseOwner, "lease_owner");
  const sessionKey = requireNonEmpty(params.sessionKey, "session_key");
  const targetBindingJson = serializeTargetBinding(params.targetBinding);
  const leaseExpiresAt = requireFutureLease(params.leaseExpiresAt, now);
  db.exec("BEGIN IMMEDIATE");
  try {
    const claimed = db.prepare("SELECT * FROM engram_queue WHERE id = ?").get(params.queueId) as QueueRow | undefined;
    if (!claimed) {
      throw new Error("engram_queue_claim_lost");
    }
    const memoryRow = db.prepare("SELECT * FROM engram_memory_settings WHERE slug = ?").get(claimed.slug) as
      | MemorySettingsRow
      | undefined;
    if (!memoryRow) {
      throw new Error("engram_memory_space_not_found");
    }
    let pendingSnapshot = withRequiredInitialCleanup(memorySettingsFromRow(memoryRow), {
      hasWork: params.pendingSnapshot.length > 0,
      inboxFiles: 0,
      pendingKeys: [...new Set(params.pendingSnapshot)],
      hasZoneWork: false,
    }).pendingKeys;
    const initialCleanupMode = engramCleanupModeFromPendingKeys(pendingSnapshot);
    if (initialCleanupMode === "first_sleep") {
      pendingSnapshot = pendingSnapshot.filter((key) => key !== ENGRAM_PERIODIC_CLEANUP_PENDING_KEY);
    } else {
      const hasOrdinaryPending = pendingSnapshot.some((key) => engramCleanupModeFromPendingKeys([key]) === "none");
      if (
        initialCleanupMode === "none" &&
        hasOrdinaryPending &&
        isPeriodicEngramCleanupDue({
          successfulRunsSinceCleanup: memoryRow.successful_runs_since_cleanup,
          lastCleanupAttemptAt: memoryRow.last_cleanup_attempt_at,
          now,
        })
      ) {
        pendingSnapshot.push(ENGRAM_PERIODIC_CLEANUP_PENDING_KEY);
      }
      if (engramCleanupModeFromPendingKeys(pendingSnapshot) === "periodic" && !hasOrdinaryPending) {
        throw new Error("engram_periodic_cleanup_requires_pending_work");
      }
    }
    const prepared = db
      .prepare(
        `UPDATE engram_queue
          SET session_key = ?, target_binding_json = ?, pending_snapshot_json = ?,
              started_at = COALESCE(started_at, ?), lease_expires_at = ?, updated_at = ?
        WHERE id = ? AND status = 'launching' AND lease_owner = ?
          AND lease_expires_at IS NOT NULL AND lease_expires_at > ?
          AND (session_key IS NULL OR session_key = ?)`,
      )
      .run(
        sessionKey,
        targetBindingJson,
        JSON.stringify(pendingSnapshot),
        now,
        leaseExpiresAt,
        now,
        params.queueId,
        owner,
        now,
        sessionKey,
      );
    if (Number(prepared.changes) !== 1) {
      throw new Error("engram_queue_claim_lost");
    }
    const row = db.prepare("SELECT * FROM engram_queue WHERE id = ?").get(params.queueId) as QueueRow | undefined;
    if (!row) {
      throw new Error("engram_prepared_launch_disappeared");
    }
    const startedAt = row.started_at ?? now;
    const startedIso = new Date(startedAt).toISOString();
    const memoryUpdated = db
      .prepare("UPDATE engram_memory_settings SET last_started_at = ?, updated_at = ? WHERE slug = ?")
      .run(startedIso, startedIso, row.slug);
    if (Number(memoryUpdated.changes) !== 1) {
      throw new Error("engram_memory_space_not_found");
    }
    db.exec("COMMIT");
    return queueFromRow(row);
  } catch (error) {
    rollback(db, error);
  }
}

export function markEngramRunning(
  params: {
    queueId: string;
    runId: string;
    agentRunId: string;
    leaseOwner: string;
  },
  db: DatabaseSync = getPlayerOneDb(),
): EngramRun {
  const startedAt = Date.now();
  const startedIso = new Date(startedAt).toISOString();
  const owner = requireNonEmpty(params.leaseOwner, "lease_owner");
  const runId = requireNonEmpty(params.runId, "run_id");
  const agentRunId = requireNonEmpty(params.agentRunId, "agent_run_id");
  db.exec("BEGIN IMMEDIATE");
  try {
    const coordinator = getEngramCoordinatorSettings(db);
    const nextHealthCheckAt = startedAt + coordinator.healthCheckIntervalMinutes * MINUTE_MS;
    const leaseExpiresAt =
      nextHealthCheckAt + coordinator.healthReplyMinutes * MINUTE_MS + ENGRAM_HEALTH_LEASE_GRACE_MS;
    const marked = db
      .prepare(
        `UPDATE engram_queue
          SET status = 'running', started_at = ?, agent_run_id = ?,
              last_checkpoint_at = ?, next_health_check_at = ?, health_check_deadline = NULL,
              lease_expires_at = ?, updated_at = ?
        WHERE id = ? AND status = 'launching' AND lease_owner = ?
          AND lease_expires_at IS NOT NULL AND lease_expires_at > ?
          AND session_key IS NOT NULL`,
      )
      .run(
        startedAt,
        agentRunId,
        startedAt,
        nextHealthCheckAt,
        leaseExpiresAt,
        startedAt,
        params.queueId,
        owner,
        startedAt,
      );
    if (Number(marked.changes) !== 1) {
      throw new Error("engram_queue_claim_lost");
    }
    const queue = db.prepare("SELECT * FROM engram_queue WHERE id = ?").get(params.queueId) as QueueRow | undefined;
    if (!queue?.session_key || !queue.target_binding_json) {
      throw new Error("engram_prepared_launch_missing");
    }
    const pendingSnapshot = parseStringArray(queue.pending_snapshot_json);
    const cleanupMode = engramCleanupModeFromPendingKeys(pendingSnapshot);
    db.prepare(
      `INSERT INTO engram_runs
         (id, queue_id, slug, trigger_kind, reason, status, queued_at, started_at,
          session_key, agent_run_id, target_binding_json, pending_before,
          inbox_items_admitted_json, organize_once_items_admitted_json,
          cleanup_pending_before)
       VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      runId,
      queue.id,
      queue.slug,
      queue.trigger_kind,
      queue.reason,
      queue.queued_at,
      startedAt,
      queue.session_key,
      agentRunId,
      queue.target_binding_json,
      pendingSnapshot.length,
      JSON.stringify(pendingItems(pendingSnapshot, inboxItemFromPendingKey)),
      JSON.stringify(pendingItems(pendingSnapshot, organizeOnceItemFromPendingKey)),
      engramCleanupModeFromPendingKeys(pendingSnapshot) === "none" ? 0 : 1,
    );
    const memoryUpdated = db
      .prepare(
        `UPDATE engram_memory_settings
            SET last_started_at = ?,
                last_cleanup_attempt_at = CASE WHEN ? = 1 THEN ? ELSE last_cleanup_attempt_at END,
                updated_at = ?
          WHERE slug = ?`,
      )
      .run(startedIso, cleanupMode === "none" ? 0 : 1, startedIso, startedIso, queue.slug);
    if (Number(memoryUpdated.changes) !== 1) {
      throw new Error("engram_memory_space_not_found");
    }
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  const run = getEngramRun(runId, db);
  if (!run) {
    throw new Error("engram_run_missing_after_start");
  }
  return run;
}

export function adoptEngramContinuationRun(
  params: {
    queueId: string;
    sessionKey: string;
    previousAgentRunId: string;
    agentRunId: string;
    leaseOwner: string;
    now?: number;
  },
  db: DatabaseSync = getPlayerOneDb(),
): EngramQueueItem {
  const now = requireTimestamp(params.now ?? Date.now(), "now");
  const queueId = requireNonEmpty(params.queueId, "queue_id");
  const sessionKey = requireNonEmpty(params.sessionKey, "session_key");
  const previousAgentRunId = requireNonEmpty(params.previousAgentRunId, "previous_agent_run_id");
  const agentRunId = requireNonEmpty(params.agentRunId, "agent_run_id");
  const leaseOwner = requireNonEmpty(params.leaseOwner, "lease_owner");
  db.exec("BEGIN IMMEDIATE");
  try {
    const updated = db
      .prepare(
        `UPDATE engram_queue
            SET agent_run_id = ?, updated_at = ?
          WHERE id = ? AND status = 'running' AND session_key = ?
            AND agent_run_id = ? AND lease_owner = ?
            AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`,
      )
      .run(agentRunId, now, queueId, sessionKey, previousAgentRunId, leaseOwner, now);
    if (Number(updated.changes) !== 1) {
      throw new Error("engram_continuation_adoption_lost");
    }
    const runUpdated = db
      .prepare(
        `UPDATE engram_runs
            SET agent_run_id = ?
          WHERE id = ? AND status = 'running' AND agent_run_id = ?`,
      )
      .run(agentRunId, queueId, previousAgentRunId);
    if (Number(runUpdated.changes) !== 1) {
      throw new Error("engram_continuation_run_missing");
    }
    const row = db.prepare("SELECT * FROM engram_queue WHERE id = ?").get(queueId) as QueueRow | undefined;
    if (!row) {
      throw new Error("engram_continuation_queue_missing");
    }
    db.exec("COMMIT");
    return queueFromRow(row);
  } catch (error) {
    rollback(db, error);
  }
}

export function recordEngramCheckpoint(
  params: { queueId: string; leaseOwner: string; now?: number },
  db: DatabaseSync = getPlayerOneDb(),
): EngramQueueItem {
  const now = requireTimestamp(params.now ?? Date.now(), "now");
  const owner = requireNonEmpty(params.leaseOwner, "lease_owner");
  db.exec("BEGIN IMMEDIATE");
  try {
    const coordinator = getEngramCoordinatorSettings(db);
    const nextHealthCheckAt = now + coordinator.healthCheckIntervalMinutes * MINUTE_MS;
    const leaseExpiresAt =
      nextHealthCheckAt + coordinator.healthReplyMinutes * MINUTE_MS + ENGRAM_HEALTH_LEASE_GRACE_MS;
    const checkpointed = db
      .prepare(
        `UPDATE engram_queue
            SET last_checkpoint_at = ?, next_health_check_at = ?,
                health_check_deadline = NULL, lease_expires_at = ?, updated_at = ?
          WHERE id = ? AND status = 'running' AND lease_owner = ?
            AND health_check_deadline IS NOT NULL AND health_check_deadline > ?
            AND next_health_check_at IS NULL
            AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`,
      )
      .run(now, nextHealthCheckAt, leaseExpiresAt, now, params.queueId, owner, now, now);
    if (Number(checkpointed.changes) !== 1) {
      throw new Error("engram_checkpoint_claim_lost");
    }
    const row = db.prepare("SELECT * FROM engram_queue WHERE id = ?").get(params.queueId) as QueueRow | undefined;
    if (!row) {
      throw new Error("engram_checkpoint_disappeared");
    }
    db.exec("COMMIT");
    return queueFromRow(row);
  } catch (error) {
    rollback(db, error);
  }
}

export function markEngramHealthCheckSent(
  params: { queueId: string; leaseOwner: string; now?: number },
  db: DatabaseSync = getPlayerOneDb(),
): EngramQueueItem {
  const now = requireTimestamp(params.now ?? Date.now(), "now");
  const owner = requireNonEmpty(params.leaseOwner, "lease_owner");
  db.exec("BEGIN IMMEDIATE");
  try {
    const coordinator = getEngramCoordinatorSettings(db);
    const deadline = now + coordinator.healthReplyMinutes * MINUTE_MS;
    const leaseExpiresAt = deadline + ENGRAM_HEALTH_LEASE_GRACE_MS;
    const marked = db
      .prepare(
        `UPDATE engram_queue
            SET next_health_check_at = NULL, health_check_deadline = ?,
                lease_expires_at = ?, updated_at = ?
          WHERE id = ? AND status = 'running' AND lease_owner = ?
            AND next_health_check_at IS NOT NULL AND next_health_check_at <= ?
            AND health_check_deadline IS NULL
            AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`,
      )
      .run(deadline, leaseExpiresAt, now, params.queueId, owner, now, now);
    if (Number(marked.changes) !== 1) {
      throw new Error("engram_health_check_claim_lost");
    }
    const row = db.prepare("SELECT * FROM engram_queue WHERE id = ?").get(params.queueId) as QueueRow | undefined;
    if (!row) {
      throw new Error("engram_health_check_disappeared");
    }
    db.exec("COMMIT");
    return queueFromRow(row);
  } catch (error) {
    rollback(db, error);
  }
}

/**
 * Roll an unanswered health check's reply deadline forward because the run is
 * demonstrably still alive (old tracker #627): its session is still being
 * written. The typed probe can only join the run between model turns, so an
 * unanswered check is not evidence of a stall; silence is, and the caller
 * decides that from the session's own activity before calling this.
 *
 * The deadline may already have lapsed -- that is the normal case here. The
 * lease moves with the deadline so the recovery sweep keeps agreeing with the
 * health supervisor.
 */
export function extendEngramHealthCheckDeadline(
  params: { queueId: string; leaseOwner: string; now?: number },
  db: DatabaseSync = getPlayerOneDb(),
): EngramQueueItem {
  const now = requireTimestamp(params.now ?? Date.now(), "now");
  const owner = requireNonEmpty(params.leaseOwner, "lease_owner");
  db.exec("BEGIN IMMEDIATE");
  try {
    const coordinator = getEngramCoordinatorSettings(db);
    const deadline = now + coordinator.healthReplyMinutes * MINUTE_MS;
    const leaseExpiresAt = deadline + ENGRAM_HEALTH_LEASE_GRACE_MS;
    const extended = db
      .prepare(
        `UPDATE engram_queue
            SET health_check_deadline = ?, lease_expires_at = ?, updated_at = ?
          WHERE id = ? AND status = 'running' AND lease_owner = ?
            AND next_health_check_at IS NULL
            AND health_check_deadline IS NOT NULL
            AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`,
      )
      .run(deadline, leaseExpiresAt, now, params.queueId, owner, now);
    if (Number(extended.changes) !== 1) {
      throw new Error("engram_health_check_claim_lost");
    }
    const row = db.prepare("SELECT * FROM engram_queue WHERE id = ?").get(params.queueId) as QueueRow | undefined;
    if (!row) {
      throw new Error("engram_health_check_disappeared");
    }
    db.exec("COMMIT");
    return queueFromRow(row);
  } catch (error) {
    rollback(db, error);
  }
}

export function listEngramHealthChecksDue(
  now = Date.now(),
  limit = 100,
  db: DatabaseSync = getPlayerOneDb(),
): EngramQueueItem[] {
  const boundedLimit = positiveInteger(limit, "limit", 1, 200);
  return (
    db
      .prepare(
        `SELECT * FROM engram_queue
          WHERE status = 'running' AND next_health_check_at IS NOT NULL
            AND next_health_check_at <= ? AND health_check_deadline IS NULL
          ORDER BY next_health_check_at, id
          LIMIT ?`,
      )
      .all(now, boundedLimit) as QueueRow[]
  ).map(queueFromRow);
}

export function listEngramMissedHealthChecks(
  now = Date.now(),
  limit = 100,
  db: DatabaseSync = getPlayerOneDb(),
): EngramQueueItem[] {
  const boundedLimit = positiveInteger(limit, "limit", 1, 200);
  return (
    db
      .prepare(
        `SELECT * FROM engram_queue
          WHERE status = 'running' AND health_check_deadline IS NOT NULL
            AND health_check_deadline <= ?
          ORDER BY health_check_deadline, id
          LIMIT ?`,
      )
      .all(now, boundedLimit) as QueueRow[]
  ).map(queueFromRow);
}

export function getEngramRun(runId: string, db: DatabaseSync = getPlayerOneDb()): EngramRun | null {
  const row = db.prepare("SELECT * FROM engram_runs WHERE id = ?").get(runId) as RunRow | undefined;
  return row ? runFromRow(row) : null;
}

export function getActiveEngramBySession(
  sessionKey: string,
  db: DatabaseSync = getPlayerOneDb(),
): EngramQueueItem | null {
  const row = db
    .prepare("SELECT * FROM engram_queue WHERE status IN ('launching', 'running') AND session_key = ? LIMIT 1")
    .get(sessionKey) as QueueRow | undefined;
  return row ? queueFromRow(row) : null;
}

export function listEngramRuns(
  params: { limit?: number; offset?: number; slug?: string } = {},
  db: DatabaseSync = getPlayerOneDb(),
): EngramRunHistoryPage {
  const { limit, offset } = pageBounds(params);
  const slug = params.slug?.trim() || null;
  const totalRow = slug
    ? (db.prepare("SELECT COUNT(*) AS count FROM engram_runs WHERE slug = ?").get(slug) as {
        count: number;
      })
    : (db.prepare("SELECT COUNT(*) AS count FROM engram_runs").get() as { count: number });
  const rows = slug
    ? (db
        .prepare("SELECT * FROM engram_runs WHERE slug = ? ORDER BY started_at DESC, id LIMIT ? OFFSET ?")
        .all(slug, limit, offset) as RunRow[])
    : (db
        .prepare("SELECT * FROM engram_runs ORDER BY started_at DESC, id LIMIT ? OFFSET ?")
        .all(limit, offset) as RunRow[]);
  const items = rows.map(runFromRow);
  const total = totalRow.count;
  const daily = slug
    ? (
        db
          .prepare(
            `SELECT * FROM engram_run_history_daily
              WHERE slug = ?
              ORDER BY day DESC
              LIMIT ?`,
          )
          .all(slug, ENGRAM_RUN_DAILY_HISTORY_LIMIT) as RunHistoryDailyRow[]
      ).map(runHistoryDailyFromRow)
    : [];
  return { items, total, hasMore: offset + items.length < total, limit, offset, daily };
}

function cancelQueueRowInTransaction(queue: QueueRow, reason: string, finishedAt: number, db: DatabaseSync): string {
  const error = reason.slice(0, 2000);
  const pendingSnapshot = parseStringArray(queue.pending_snapshot_json);
  let runId: string;
  if (queue.status === "running") {
    const activeRun = db
      .prepare("SELECT id FROM engram_runs WHERE queue_id = ? AND status = 'running'")
      .get(queue.id) as { id: string } | undefined;
    if (!activeRun) {
      throw new Error("engram_active_run_missing");
    }
    const settled = db
      .prepare(
        `UPDATE engram_runs
              SET status = 'cancelled', finished_at = ?, error = ?
            WHERE id = ? AND status = 'running'`,
      )
      .run(finishedAt, error, activeRun.id);
    if (Number(settled.changes) !== 1) {
      throw new Error("engram_run_cancellation_lost");
    }
    runId = activeRun.id;
  } else {
    runId = `engram-cancel:${queue.id}`;
    db.prepare(
      `INSERT INTO engram_runs
         (id, queue_id, slug, trigger_kind, reason, status, queued_at, started_at,
          finished_at, session_key, agent_run_id, target_binding_json, pending_before, error,
          inbox_items_admitted_json, organize_once_items_admitted_json,
          cleanup_pending_before)
       VALUES (?, ?, ?, ?, ?, 'cancelled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      runId,
      queue.id,
      queue.slug,
      queue.trigger_kind,
      queue.reason,
      queue.queued_at,
      queue.started_at ?? finishedAt,
      finishedAt,
      queue.session_key ?? `agent:engram:cancelled:${queue.slug}:${finishedAt}`,
      queue.agent_run_id,
      queue.target_binding_json,
      pendingSnapshot.length,
      error,
      JSON.stringify(pendingItems(pendingSnapshot, inboxItemFromPendingKey)),
      JSON.stringify(pendingItems(pendingSnapshot, organizeOnceItemFromPendingKey)),
      engramCleanupModeFromPendingKeys(pendingSnapshot) === "none" ? 0 : 1,
    );
  }
  recordTerminalEngramRunHistoryInTransaction(runId, db);

  const deleted = db.prepare("DELETE FROM engram_queue WHERE id = ? AND status = ?").run(queue.id, queue.status);
  if (Number(deleted.changes) !== 1) {
    throw new Error("engram_queue_cancellation_lost");
  }
  return runId;
}

export function cancelActiveEngram(
  queueId: string,
  reason: string,
  db: DatabaseSync = getPlayerOneDb(),
): EngramRun | null {
  const id = requireNonEmpty(queueId, "queue_id");
  const error = requireNonEmpty(reason, "cancellation_reason");
  const finishedAt = Date.now();
  let runId: string | null = null;
  db.exec("BEGIN IMMEDIATE");
  try {
    const queue = db
      .prepare("SELECT * FROM engram_queue WHERE id = ? AND status IN ('launching', 'running')")
      .get(id) as QueueRow | undefined;
    if (!queue) {
      db.exec("COMMIT");
      return null;
    }
    runId = cancelQueueRowInTransaction(queue, error, finishedAt, db);
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return runId ? getEngramRun(runId, db) : null;
}

/**
 * Cleanly settle every active Engram during a graceful coordinator shutdown
 * and place each enabled Memory Space back at the head of `engram_queue`
 * without recording a failure episode or opening any cooldown (T-1211).
 *
 * Active `engram_runs` rows are settled as `cancelled`, their old queue rows
 * are removed (preserving `idx_engram_runs_queue` uniqueness), and fresh
 * queued rows are inserted ahead of existing queued items in their original
 * relative order. Each Space keeps its `last_started_at` so the 60-minute
 * per-Space start floor still bounds repeated config/SIGUSR1 restarts, and the
 * 5-minute startup grace still guards restarts.
 */
export function requeueActiveEngramsForShutdown(
  reason: string,
  now = Date.now(),
  db: DatabaseSync = getPlayerOneDb(),
): { cancelledRunIds: string[]; requeuedIds: string[] } {
  const shutdownReason = requireNonEmpty(reason, "cancellation_reason");
  const finishedAt = requireTimestamp(now, "now");
  const cancelledRunIds: string[] = [];
  const requeuedIds: string[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    const active = db
      .prepare(
        `SELECT * FROM engram_queue
          WHERE status IN ('launching', 'running')
          ORDER BY priority DESC, queued_at ASC, id ASC`,
      )
      .all() as QueueRow[];
    if (active.length === 0) {
      db.exec("COMMIT");
      return { cancelledRunIds, requeuedIds };
    }
    const queuedBounds = db
      .prepare(
        `SELECT MAX(priority) AS max_priority, MIN(queued_at) AS min_queued_at
           FROM engram_queue
          WHERE status = 'queued'`,
      )
      .get() as { max_priority: number | null; min_queued_at: number | null };
    const minActiveQueuedAt = Math.min(...active.map((row) => row.queued_at));
    const headBaseQueuedAt =
      queuedBounds.min_queued_at !== null
        ? Math.min(queuedBounds.min_queued_at - active.length, minActiveQueuedAt)
        : minActiveQueuedAt;
    for (let index = 0; index < active.length; index += 1) {
      const item = active[index];
      cancelledRunIds.push(cancelQueueRowInTransaction(item, shutdownReason, finishedAt, db));
      const memory = db.prepare("SELECT sleep_enabled FROM engram_memory_settings WHERE slug = ?").get(item.slug) as
        | { sleep_enabled: number }
        | undefined;
      if (!memory || memory.sleep_enabled !== 1) {
        continue;
      }
      const nextId = randomUUID();
      const headPriority = Math.max(item.priority, queuedBounds.max_priority ?? item.priority);
      const headQueuedAt = queuedBounds.min_queued_at !== null ? Math.max(0, headBaseQueuedAt + index) : item.queued_at;
      const headNotBeforeAt = Math.min(item.not_before_at, finishedAt);
      db.prepare(
        `INSERT INTO engram_queue
           (id, slug, trigger_kind, reason, priority, status, queued_at, not_before_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      ).run(nextId, item.slug, item.trigger_kind, item.reason, headPriority, headQueuedAt, headNotBeforeAt, finishedAt);
      requeuedIds.push(nextId);
    }
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return { cancelledRunIds, requeuedIds };
}

/**
 * Remove a Memory Space from the coordinator: its `engram_memory_settings` row
 * and any queue row for the same slug, in ONE transaction.
 *
 * Deleting the settings row on its own is not enough and is not safe.
 * `engram_queue.slug` carries `ON DELETE CASCADE`, so a bare settings delete
 * silently drops a live queue row without writing a run -- the sleep agent keeps
 * working with nothing left to settle it. Any queue row is therefore cancelled
 * first through the ordinary cancellation path, which records the `cancelled`
 * run and its daily history before the row goes.
 *
 * Settling it here also removes a route into the global safety cooldown. Left
 * alone, an active row for a Space that has gone is discovered by the next scan
 * and put through `failSuspicious` ("The target Memory Space disappeared from
 * the registry during its active Engram run"), which advances the consecutive
 * failure counter behind the 24h cooldown (old tracker #627).
 *
 * Before old tracker #643 nothing removed this row at all: `memory_system_delete`
 * unregistered the Space plugin-side, trashed the folder, and left the
 * coordinator row behind with `sleep_enabled = 1` forever. Those orphans are
 * inert, because the scan skips slugs that are no longer registered, but they
 * accumulate on every Space anyone deletes.
 */
export function deleteEngramMemory(
  slug: string,
  reason: string,
  now = Date.now(),
  db: DatabaseSync = getPlayerOneDb(),
): EngramMemoryDeletion {
  const normalized = requireNonEmpty(slug, "slug");
  const cancellationReason = requireNonEmpty(reason, "cancellation_reason");
  const finishedAt = requireTimestamp(now, "now");
  let result: EngramMemoryDeletion;
  db.exec("BEGIN IMMEDIATE");
  try {
    const queue = db.prepare("SELECT * FROM engram_queue WHERE slug = ?").get(normalized) as QueueRow | undefined;
    const cancelledRunId = queue ? cancelQueueRowInTransaction(queue, cancellationReason, finishedAt, db) : null;
    const removed = db.prepare("DELETE FROM engram_memory_settings WHERE slug = ?").run(normalized);
    result = {
      slug: normalized,
      memorySettingsDeleted: Number(removed.changes ?? 0) > 0,
      queueItemSettled: Boolean(queue),
      cancelledRunId,
    };
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return result;
}

export function finishEngramRun(
  params: {
    runId: string;
    status: Exclude<EngramRunStatus, "running">;
    pendingAfter: number | null;
    pendingSnapshotAfter?: readonly string[] | null;
    cleanupCompleted?: boolean;
    summary?: Record<string, unknown>;
    error?: string;
    failure?: EngramFailureClassification;
    heldBackNotes?: readonly EngramHeldBackNote[];
    disableSpace?: boolean;
    now?: number;
  },
  db: DatabaseSync = getPlayerOneDb(),
): EngramRun {
  if (params.pendingAfter !== null && (!Number.isInteger(params.pendingAfter) || params.pendingAfter < 0)) {
    throw new Error("engram_pending_after_out_of_range");
  }
  const pendingSnapshotAfter = params.pendingSnapshotAfter ?? null;
  if (
    pendingSnapshotAfter !== null &&
    (pendingSnapshotAfter.some((key) => typeof key !== "string") || params.pendingAfter !== pendingSnapshotAfter.length)
  ) {
    throw new Error("engram_pending_after_mismatch");
  }
  const finishedAt = requireTimestamp(params.now ?? Date.now(), "now");
  const finishedIso = new Date(finishedAt).toISOString();
  const summaryJson = params.summary ? JSON.stringify(params.summary) : null;
  const error = params.error?.slice(0, 2000) ?? null;
  if ((params.disableSpace || params.status === "faulted") && !isPermanentMemorySpaceFailure(params.failure)) {
    throw new Error("engram_memory_fault_not_permanent_local");
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare("SELECT * FROM engram_runs WHERE id = ? AND status = 'running'").get(params.runId) as
      | RunRow
      | undefined;
    if (!row?.queue_id) {
      throw new Error("engram_run_not_active");
    }
    const run = runFromRow(row);
    const queue = db.prepare("SELECT * FROM engram_queue WHERE id = ? AND status = 'running'").get(row.queue_id) as
      | QueueRow
      | undefined;
    if (!queue) {
      throw new Error("engram_queue_settlement_lost");
    }
    const pendingSnapshotBefore = parseStringArray(queue.pending_snapshot_json);
    const cleanupMode = engramCleanupModeFromPendingKeys(pendingSnapshotBefore);
    const reportsUsefulCompletion = params.status === "completed" || params.status === "partial";
    if (reportsUsefulCompletion && run.cleanupPendingBefore && typeof params.cleanupCompleted !== "boolean") {
      throw new Error("engram_cleanup_completion_required");
    }
    const cleanupCompleted =
      run.cleanupPendingBefore && typeof params.cleanupCompleted === "boolean" ? params.cleanupCompleted : null;
    const advancesLastSleep = reportsUsefulCompletion && !(cleanupMode === "first_sleep" && cleanupCompleted !== true);
    const cleanupSucceeded = advancesLastSleep && cleanupCompleted === true;
    const initialCleanupSucceeded = cleanupMode === "first_sleep" && cleanupSucceeded;
    if (
      cleanupSucceeded &&
      (pendingSnapshotAfter === null || engramCleanupModeFromPendingKeys(pendingSnapshotAfter) !== "none")
    ) {
      throw new Error("engram_cleanup_completion_unverified");
    }
    const inboxItemsCleared =
      pendingSnapshotAfter === null
        ? null
        : clearedPendingItems(pendingSnapshotBefore, pendingSnapshotAfter, inboxItemFromPendingKey);
    const inboxItemsRemaining =
      pendingSnapshotAfter === null
        ? null
        : remainingPendingItems(pendingSnapshotBefore, pendingSnapshotAfter, inboxItemFromPendingKey);
    const organizeOnceItemsCleared =
      pendingSnapshotAfter === null
        ? null
        : clearedPendingItems(pendingSnapshotBefore, pendingSnapshotAfter, organizeOnceItemFromPendingKey);
    const settled = db
      .prepare(
        `UPDATE engram_runs
          SET status = ?, finished_at = ?, pending_after = ?, summary_json = ?, error = ?,
              failure_scope = ?, failure_permanence = ?, failure_category = ?, failure_code = ?,
              inbox_items_cleared_json = ?, inbox_items_remaining_json = ?,
              organize_once_items_cleared_json = ?,
              cleanup_pending_after = ?, cleanup_completed = ?
        WHERE id = ? AND status = 'running'`,
      )
      .run(
        params.status,
        finishedAt,
        params.pendingAfter,
        summaryJson,
        error,
        params.failure?.scope ?? null,
        params.failure?.permanence ?? null,
        params.failure?.category ?? null,
        params.failure?.code ?? null,
        inboxItemsCleared === null ? null : JSON.stringify(inboxItemsCleared),
        inboxItemsRemaining === null ? null : JSON.stringify(inboxItemsRemaining),
        organizeOnceItemsCleared === null ? null : JSON.stringify(organizeOnceItemsCleared),
        pendingSnapshotAfter === null
          ? null
          : engramCleanupModeFromPendingKeys(pendingSnapshotAfter) === "none"
            ? 0
            : 1,
        cleanupCompleted === null ? null : cleanupCompleted ? 1 : 0,
        run.id,
      );
    if (Number(settled.changes) !== 1) {
      throw new Error("engram_run_not_active");
    }
    recordTerminalEngramRunHistoryInTransaction(run.id, db);
    const deleted = db
      .prepare(
        `DELETE FROM engram_queue
          WHERE id = ? AND status = 'running' AND session_key = ? AND agent_run_id = ?`,
      )
      .run(row.queue_id, run.sessionKey, run.agentRunId);
    if (Number(deleted.changes) !== 1) {
      throw new Error("engram_queue_settlement_lost");
    }
    const faulted = params.disableSpace === true || params.status === "faulted";
    const recordsFault = faulted || params.status === "failed" || params.status === "timed_out";
    const incomingHeldBack = params.heldBackNotes ?? [];
    let nextHeldBackJson: string | null | undefined;
    if (incomingHeldBack.length > 0) {
      const existingRow = db
        .prepare("SELECT held_back_notes_json FROM engram_memory_settings WHERE slug = ?")
        .get(run.slug) as { held_back_notes_json: string | null } | undefined;
      const merged = mergeHeldBackNotes(parseHeldBackNotes(existingRow?.held_back_notes_json), incomingHeldBack);
      nextHeldBackJson = merged.length > 0 ? JSON.stringify(merged) : null;
    }
    const memoryUpdated = db
      .prepare(
        `UPDATE engram_memory_settings
          SET last_sleep_at = CASE WHEN ? = 1 THEN ? ELSE last_sleep_at END,
              sleep_enabled = CASE WHEN ? = 1 THEN 0 ELSE sleep_enabled END,
              sleep_disabled_by_fault = CASE WHEN ? = 1 THEN 1 WHEN ? = 1 THEN 0 ELSE sleep_disabled_by_fault END,
              fault_at = CASE WHEN ? = 1 THEN ? WHEN ? = 1 THEN NULL ELSE fault_at END,
              fault_reason = CASE WHEN ? = 1 THEN ? WHEN ? = 1 THEN NULL ELSE fault_reason END,
              fault_scope = CASE WHEN ? = 1 THEN ? WHEN ? = 1 THEN NULL ELSE fault_scope END,
              fault_permanence = CASE WHEN ? = 1 THEN ? WHEN ? = 1 THEN NULL ELSE fault_permanence END,
              fault_category = CASE WHEN ? = 1 THEN ? WHEN ? = 1 THEN NULL ELSE fault_category END,
              fault_code = CASE WHEN ? = 1 THEN ? WHEN ? = 1 THEN NULL ELSE fault_code END,
              park_signature = CASE WHEN ? = 1 THEN NULL ELSE park_signature END,
              parked_at = CASE WHEN ? = 1 THEN NULL ELSE parked_at END,
              consecutive_parks = CASE WHEN ? = 1 THEN 0 ELSE consecutive_parks END,
              successful_runs_since_cleanup = CASE
                WHEN ? = 0 THEN successful_runs_since_cleanup
                WHEN ? = 1 THEN 0
                ELSE successful_runs_since_cleanup + 1
              END,
              last_cleanup_completed_at = CASE
                WHEN ? = 1 THEN ? ELSE last_cleanup_completed_at
              END,
              initial_cleanup_pending = CASE
                WHEN ? = 1 THEN 0 ELSE initial_cleanup_pending
              END,
              held_back_notes_json = CASE
                WHEN ? = 1 THEN ? ELSE held_back_notes_json
              END,
              updated_at = ?
        WHERE slug = ?`,
      )
      .run(
        advancesLastSleep ? 1 : 0,
        finishedIso,
        faulted ? 1 : 0,
        faulted ? 1 : 0,
        advancesLastSleep ? 1 : 0,
        recordsFault ? 1 : 0,
        finishedIso,
        advancesLastSleep ? 1 : 0,
        recordsFault ? 1 : 0,
        error?.slice(0, 1000) ?? "Engram run faulted",
        advancesLastSleep ? 1 : 0,
        recordsFault ? 1 : 0,
        params.failure?.scope ?? null,
        advancesLastSleep ? 1 : 0,
        recordsFault ? 1 : 0,
        params.failure?.permanence ?? null,
        advancesLastSleep ? 1 : 0,
        recordsFault ? 1 : 0,
        params.failure?.category ?? null,
        advancesLastSleep ? 1 : 0,
        recordsFault ? 1 : 0,
        params.failure?.code ?? null,
        advancesLastSleep ? 1 : 0,
        // A useful run is the evidence that this Space's own failure did not
        // persist: it leaves the systemic counter and its backoff restarts
        // (#775). A success elsewhere says nothing about this signature.
        advancesLastSleep ? 1 : 0,
        advancesLastSleep ? 1 : 0,
        advancesLastSleep ? 1 : 0,
        advancesLastSleep ? 1 : 0,
        cleanupSucceeded ? 1 : 0,
        cleanupSucceeded ? 1 : 0,
        finishedIso,
        initialCleanupSucceeded ? 1 : 0,
        nextHeldBackJson !== undefined ? 1 : 0,
        nextHeldBackJson ?? null,
        finishedIso,
        run.slug,
      );
    if (Number(memoryUpdated.changes) !== 1) {
      throw new Error("engram_memory_space_not_found");
    }
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  const run = getEngramRun(params.runId, db);
  if (!run) {
    throw new Error("engram_run_missing_after_finish");
  }
  return run;
}

function faultQueueRowInTransaction(
  queue: QueueRow,
  reason: string,
  status: "faulted" | "failed" | "timed_out",
  now: number,
  db: DatabaseSync,
  disableSpace = false,
  failure?: EngramFailureClassification,
  /**
   * What was still pending when the run reported completion, for a fault the
   * run itself accepted. Only `finishEngramRun` used to record this, and a
   * fault settled through a failure episode never reaches it -- so the
   * after-columns were NULL on every faulted run and a reader could not tell
   * "the run cleared nothing" from "nobody wrote it down" (old tracker #644).
   */
  pendingSnapshotAfter?: readonly string[] | null,
): { runIds: string[]; orphaned: boolean } {
  const error = reason.slice(0, 2000);
  const nowText = new Date(now).toISOString();
  const pendingSnapshot = parseStringArray(queue.pending_snapshot_json);
  let runIds: string[] = [];
  let orphaned = false;

  if (queue.status === "running") {
    const activeRuns = db
      .prepare("SELECT id FROM engram_runs WHERE queue_id = ? AND status = 'running' ORDER BY id")
      .all(queue.id) as Array<{ id: string }>;
    runIds = activeRuns.map((run) => run.id);
    if (runIds.length === 0) {
      orphaned = true;
    } else {
      const updated = db
        .prepare(
          `UPDATE engram_runs
              SET status = ?, finished_at = ?, error = ?,
                  failure_scope = ?, failure_permanence = ?,
                  failure_category = ?, failure_code = ?
            WHERE queue_id = ? AND status = 'running'`,
        )
        .run(
          status,
          now,
          error,
          failure?.scope ?? null,
          failure?.permanence ?? null,
          failure?.category ?? null,
          failure?.code ?? null,
          queue.id,
        );
      if (pendingSnapshotAfter) {
        // A second statement rather than widening the one above: when no
        // snapshot is supplied the write must stay exactly as it was, and
        // folding NULLs into the main UPDATE would erase rather than skip.
        // `pending_after` is derived from the array, never taken on trust --
        // a length mismatch must not be able to throw inside a failure
        // episode, which is the one path that has to finish.
        const cleared = clearedPendingItems(pendingSnapshot, pendingSnapshotAfter, inboxItemFromPendingKey);
        const remaining = remainingPendingItems(pendingSnapshot, pendingSnapshotAfter, inboxItemFromPendingKey);
        const organizeCleared = clearedPendingItems(
          pendingSnapshot,
          pendingSnapshotAfter,
          organizeOnceItemFromPendingKey,
        );
        db.prepare(
          `UPDATE engram_runs
              SET pending_after = ?, inbox_items_cleared_json = ?,
                  inbox_items_remaining_json = ?, organize_once_items_cleared_json = ?
            WHERE queue_id = ? AND id IN (${runIds.map(() => "?").join(", ")})`,
        ).run(
          pendingSnapshotAfter.length,
          JSON.stringify(cleared),
          JSON.stringify(remaining),
          JSON.stringify(organizeCleared),
          queue.id,
          ...runIds,
        );
      }
      if (Number(updated.changes) !== runIds.length) {
        throw new Error("engram_run_fault_settlement_lost");
      }
    }
  } else {
    const runId = `engram-launch:${queue.id}`;
    db.prepare(
      `INSERT INTO engram_runs
         (id, queue_id, slug, trigger_kind, reason, status, queued_at, started_at,
          finished_at, session_key, agent_run_id, target_binding_json, pending_before, error,
          failure_scope, failure_permanence, failure_category, failure_code,
          inbox_items_admitted_json, organize_once_items_admitted_json,
          cleanup_pending_before)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      runId,
      queue.id,
      queue.slug,
      queue.trigger_kind,
      queue.reason,
      status,
      queue.queued_at,
      queue.started_at ?? now,
      now,
      queue.session_key ?? `agent:engram:failed:${queue.slug}:${now}`,
      queue.agent_run_id,
      queue.target_binding_json,
      pendingSnapshot.length,
      error,
      failure?.scope ?? null,
      failure?.permanence ?? null,
      failure?.category ?? null,
      failure?.code ?? null,
      JSON.stringify(pendingItems(pendingSnapshot, inboxItemFromPendingKey)),
      JSON.stringify(pendingItems(pendingSnapshot, organizeOnceItemFromPendingKey)),
      engramCleanupModeFromPendingKeys(pendingSnapshot) === "none" ? 0 : 1,
    );
    runIds = [runId];
  }
  for (const runId of runIds) {
    recordTerminalEngramRunHistoryInTransaction(runId, db);
  }

  const deleted = db.prepare("DELETE FROM engram_queue WHERE id = ? AND status = ?").run(queue.id, queue.status);
  if (Number(deleted.changes) !== 1) {
    throw new Error("engram_queue_fault_settlement_lost");
  }
  const memoryUpdated = db
    .prepare(
      `UPDATE engram_memory_settings
        SET sleep_enabled = CASE WHEN ? = 1 THEN 0 ELSE sleep_enabled END,
            sleep_disabled_by_fault = CASE WHEN ? = 1 THEN 1 ELSE sleep_disabled_by_fault END,
            fault_at = ?, fault_reason = ?,
            fault_scope = ?, fault_permanence = ?, fault_category = ?, fault_code = ?,
            updated_at = ?
      WHERE slug = ?`,
    )
    .run(
      disableSpace ? 1 : 0,
      disableSpace ? 1 : 0,
      nowText,
      reason.slice(0, 1000),
      failure?.scope ?? null,
      failure?.permanence ?? null,
      failure?.category ?? null,
      failure?.code ?? null,
      nowText,
      queue.slug,
    );
  if (Number(memoryUpdated.changes) !== 1) {
    throw new Error("engram_memory_space_not_found");
  }
  return { runIds, orphaned };
}

export function faultEngramQueueItem(
  queueId: string,
  reason: string,
  status: "failed" | "timed_out" = "failed",
  db: DatabaseSync = getPlayerOneDb(),
  disableSpace = false,
  failure?: EngramFailureClassification,
): EngramRun | null {
  if (disableSpace && !isPermanentMemorySpaceFailure(failure)) {
    throw new Error("engram_memory_fault_not_permanent_local");
  }
  const now = Date.now();
  let runId: string | null = null;
  db.exec("BEGIN IMMEDIATE");
  try {
    const queue = db.prepare("SELECT * FROM engram_queue WHERE id = ?").get(queueId) as QueueRow | undefined;
    if (!queue) {
      db.exec("COMMIT");
      return null;
    }
    const result = faultQueueRowInTransaction(queue, reason, status, now, db, disableSpace, failure);
    runId = result.runIds[0] ?? null;
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return runId ? getEngramRun(runId, db) : null;
}

/**
 * Cancel every other active Engram and open the global safety cooldown, inside
 * the caller's transaction. The trigger must already be settled, so whatever
 * is still active is a sibling. Shared by the ordinary failure episode and the
 * systemic pause (#775), so the two cannot drift apart.
 */
function applyGlobalFailureInTransaction(
  params: { reason: string; now: number; cooldownMs?: number },
  db: DatabaseSync,
): { cancelledRunIds: string[]; settings: EngramCoordinatorSettings; circuitTripped: boolean } {
  const siblings = db
    .prepare(
      `SELECT * FROM engram_queue
        WHERE status IN ('launching', 'running')
        ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, started_at, queued_at, id`,
    )
    .all() as QueueRow[];
  const cancelledRunIds: string[] = [];
  const siblingReason = `Cancelled because another Engram run triggered the global safety cooldown: ${params.reason}`;
  for (const sibling of siblings) {
    cancelledRunIds.push(cancelQueueRowInTransaction(sibling, siblingReason, params.now, db));
  }
  const transition = recordEngramSuspiciousFailureInTransaction(
    { reason: params.reason, now: params.now, cooldownMs: params.cooldownMs },
    db,
  );
  return { cancelledRunIds, ...transition };
}

/** A parked Memory Space as the systemic counter sees it. */
export type EngramParkedSpace = { slug: string; signature: string };

export type EngramMemorySpaceParkResult = {
  /** False when the trigger was no longer active (another settlement won); nothing was written. */
  applied: boolean;
  faultedRunIds: string[];
  cooldownUntil: number | null;
  /** This park's place in the Space's run of parks without a useful run between. */
  consecutiveParks: number;
  signature: string | null;
  /** Distinct Spaces parked with this signature inside the window, this one included. */
  sameFailureSlugs: string[];
  /** Every Space parked inside the window, whatever its signature, this one included. */
  parkedSpaces: EngramParkedSpace[];
  /** Set when this park reached a systemic limit and paused sleep for every Space. */
  systemic: {
    /** Four failing the same way, or the six-of-anything net. */
    basis: "same_failure" | "mixed_failures";
    /** The Spaces that tripped it, with their signatures. */
    spaces: EngramParkedSpace[];
    reason: string;
    cancelledRunIds: string[];
    settings: EngramCoordinatorSettings;
    circuitTripped: boolean;
  } | null;
};

type EngramMemorySpacePark = Omit<EngramMemorySpaceParkResult, "applied" | "faultedRunIds">;

/** Nothing was parked. */
function notParked(): EngramMemorySpaceParkResult {
  return {
    applied: false,
    faultedRunIds: [],
    cooldownUntil: null,
    consecutiveParks: 0,
    signature: null,
    sameFailureSlugs: [],
    parkedSpaces: [],
    systemic: null,
  };
}

/**
 * The park itself, inside the caller's transaction: the Space's backed-off
 * cooldown, its entry in the systemic counter, and the global path when this
 * park reaches a systemic limit.
 */
function parkMemorySpaceInTransaction(
  params: {
    slug: string;
    failure: EngramFailureClassification;
    now: number;
    cooldownProfile?: EngramMemoryParkCooldownProfile;
    restoreLastStartedAt?: string | null;
  },
  db: DatabaseSync,
): EngramMemorySpacePark {
  const { slug, failure, now, cooldownProfile = "standard", restoreLastStartedAt } = params;
  const memory = db.prepare("SELECT consecutive_parks FROM engram_memory_settings WHERE slug = ?").get(slug) as
    | { consecutive_parks: number }
    | undefined;
  if (!memory) {
    throw new Error("engram_memory_space_not_found");
  }
  const consecutiveParks = memory.consecutive_parks + 1;
  const cooldownMs =
    cooldownProfile === "short"
      ? engramMemoryPreRunRetryCooldownMs(consecutiveParks)
      : engramMemoryParkCooldownMs(consecutiveParks);
  const cooldownUntil = now + cooldownMs;
  const signature = engramFailureSignature(failure);
  const updatedAtIso = new Date(now).toISOString();
  const parked =
    restoreLastStartedAt !== undefined
      ? db
          .prepare(
            `UPDATE engram_memory_settings
                SET cooldown_until = ?, park_signature = ?, parked_at = ?, consecutive_parks = ?,
                    last_started_at = ?, updated_at = ?
              WHERE slug = ?`,
          )
          .run(cooldownUntil, signature, now, consecutiveParks, restoreLastStartedAt, updatedAtIso, slug)
      : db
          .prepare(
            `UPDATE engram_memory_settings
                SET cooldown_until = ?, park_signature = ?, parked_at = ?, consecutive_parks = ?, updated_at = ?
              WHERE slug = ?`,
          )
          .run(cooldownUntil, signature, now, consecutiveParks, updatedAtIso, slug);
  if (Number(parked.changes) !== 1) {
    throw new Error("engram_memory_space_not_found");
  }
  const parkedSpaces = (
    db
      .prepare(
        `SELECT slug, park_signature AS signature FROM engram_memory_settings
          WHERE park_signature IS NOT NULL AND parked_at > ?
          ORDER BY parked_at, slug`,
      )
      .all(now - ENGRAM_SYSTEMIC_FAILURE_WINDOW_MS) as EngramParkedSpace[]
  ).map((row) => ({ slug: row.slug, signature: row.signature }));
  const sameFailure = parkedSpaces.filter((space) => space.signature === signature);
  const sameFailureSlugs = sameFailure.map((space) => space.slug);
  const hours = Math.round(ENGRAM_SYSTEMIC_FAILURE_WINDOW_MS / (60 * 60 * 1000));
  let systemic: EngramMemorySpaceParkResult["systemic"] = null;
  // The same signature is the main rule and wins when both hold; the
  // six-of-anything net only catches what differing codes would hide.
  if (sameFailure.length >= ENGRAM_SYSTEMIC_FAILURE_SPACE_LIMIT) {
    const systemicReason =
      `${sameFailure.length} Memory Spaces failed the same way (${signature}) within ${hours} hours: ` +
      `${sameFailureSlugs.map((spaceSlug) => JSON.stringify(spaceSlug)).join(", ")}. Latest: ${failure.reason}`;
    systemic = {
      basis: "same_failure",
      spaces: sameFailure,
      reason: systemicReason,
      ...applyGlobalFailureInTransaction({ reason: systemicReason, now }, db),
    };
  } else if (parkedSpaces.length >= ENGRAM_SYSTEMIC_ANY_FAILURE_SPACE_LIMIT) {
    const systemicReason =
      `${parkedSpaces.length} Memory Spaces failed within ${hours} hours in different ways, so the cause may be shared: ` +
      `${parkedSpaces.map((space) => `${JSON.stringify(space.slug)} (${space.signature})`).join(", ")}. ` +
      `Latest: ${failure.reason}`;
    systemic = {
      basis: "mixed_failures",
      spaces: parkedSpaces,
      reason: systemicReason,
      ...applyGlobalFailureInTransaction({ reason: systemicReason, now }, db),
    };
  }
  return { cooldownUntil, consecutiveParks, signature, sameFailureSlugs, parkedSpaces, systemic };
}

/**
 * Park ONE Memory Space after its run ended with a fault confined to it that is
 * not certainly permanent: a clean end without verified completion (#710), or
 * an accepted `memory_space` fault that is `transient` or `unknown` (#775).
 *
 * The run is settled as failed with its classification, exactly as a global
 * episode would settle it, and the Space's own `cooldown_until` is set. The
 * cooldown backs off with each park in a row (`engramMemoryParkCooldownMs`),
 * so one Space failing alone costs at most one pass a week.
 *
 * The Space also becomes an entry in the systemic counter: its failure
 * signature and when it was parked. One row per Space, so a Space failing again
 * refreshes its entry rather than adding a second. When the distinct Spaces
 * with this signature inside `ENGRAM_SYSTEMIC_FAILURE_WINDOW_MS` reach
 * `ENGRAM_SYSTEMIC_FAILURE_SPACE_LIMIT`, the same transaction takes the
 * ordinary global path: siblings cancelled, the 24-hour cooldown opened and the
 * failure streak advanced, so repeated systemic pauses still reach the
 * seven-failure lock. Everything lives in 1p.db, so a gateway restart cannot
 * reset a systemic problem to zero.
 */
export function recordEngramMemorySpaceCooldown(
  params: {
    triggerQueueId: string;
    reason: string;
    failure: EngramFailureClassification;
    /** What the run said was still pending, for a fault it accepted (#644). */
    pendingSnapshotAfter?: readonly string[] | null;
    cooldownProfile?: EngramMemoryParkCooldownProfile;
    /** When a launch failed before any run started, restore the prior `last_started_at` so the short retry is not blocked by the 60-minute start floor. */
    restoreLastStartedAt?: string | null;
    now?: number;
  },
  db: DatabaseSync = getPlayerOneDb(),
): EngramMemorySpaceParkResult {
  const triggerQueueId = requireNonEmpty(params.triggerQueueId, "trigger_queue_id");
  const reason = requireNonEmpty(params.reason, "failure_reason");
  const now = requireTimestamp(params.now ?? Date.now(), "now");
  if (!isParkableMemorySpaceFailure(params.failure)) {
    throw new Error("engram_memory_park_requires_local_non_permanent_fault");
  }
  const failure = params.failure;
  let result: EngramMemorySpaceParkResult;
  db.exec("BEGIN IMMEDIATE");
  try {
    const trigger = db
      .prepare("SELECT * FROM engram_queue WHERE id = ? AND status IN ('launching', 'running')")
      .get(triggerQueueId) as QueueRow | undefined;
    if (!trigger) {
      db.exec("COMMIT");
      return notParked();
    }
    const faulted = faultQueueRowInTransaction(
      trigger,
      reason,
      "failed",
      now,
      db,
      false,
      failure,
      params.pendingSnapshotAfter ?? null,
    );
    result = {
      applied: true,
      faultedRunIds: faulted.runIds,
      ...parkMemorySpaceInTransaction(
        {
          slug: trigger.slug,
          failure,
          now,
          cooldownProfile: params.cooldownProfile,
          restoreLastStartedAt: params.restoreLastStartedAt,
        },
        db,
      ),
    };
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return result;
}

/**
 * Park ONE Memory Space whose check failed with a fault confined to it that is
 * not certainly permanent, where no run was started for it: the pending-work
 * scan, or baseline maintenance, meeting a file the gateway may not read
 * (`knowledge/memory-space-unreadable-fault.ts`). The same cooldown, backoff
 * and systemic counter as a run's park (`recordEngramMemorySpaceCooldown`),
 * with no run row to settle.
 *
 * A Space already in its own cooldown is left as it is (`applied` false): the
 * scan still checks it every minute, and meeting the same fault again must not
 * lengthen its cooldown or tell the operator again.
 */
export function recordEngramMemorySpaceScanCooldown(
  params: { slug: string; failure: EngramFailureClassification; now?: number },
  db: DatabaseSync = getPlayerOneDb(),
): EngramMemorySpaceParkResult {
  const slug = requireNonEmpty(params.slug, "slug");
  const now = requireTimestamp(params.now ?? Date.now(), "now");
  if (!isParkableMemorySpaceFailure(params.failure)) {
    throw new Error("engram_memory_park_requires_local_non_permanent_fault");
  }
  const failure = params.failure;
  let result: EngramMemorySpaceParkResult;
  db.exec("BEGIN IMMEDIATE");
  try {
    const memory = db.prepare("SELECT cooldown_until FROM engram_memory_settings WHERE slug = ?").get(slug) as
      | { cooldown_until: number | null }
      | undefined;
    if (!memory) {
      throw new Error("engram_memory_space_not_found");
    }
    result =
      memory.cooldown_until !== null && memory.cooldown_until > now
        ? notParked()
        : { applied: true, faultedRunIds: [], ...parkMemorySpaceInTransaction({ slug, failure, now }, db) };
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return result;
}

/**
 * The operator lifts ONE parked Memory Space early (#775). Its cooldown, its
 * entry in the systemic counter and its backoff all go, just as the global
 * clear does for every Space: lifting it is the operator saying this Space's
 * cause is dealt with. The coordinator row, including a global cooldown, is
 * untouched, and so is the Space's fault history.
 */
export function clearEngramMemorySpaceCooldown(
  slug: string,
  now = Date.now(),
  db: DatabaseSync = getPlayerOneDb(),
): EngramMemorySettings {
  const normalized = requireNonEmpty(slug, "slug");
  const updatedAt = new Date(requireTimestamp(now, "now")).toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    const cleared = db
      .prepare(
        `UPDATE engram_memory_settings
            SET cooldown_until = NULL, park_signature = NULL, parked_at = NULL, consecutive_parks = 0,
                updated_at = ?
          WHERE slug = ?`,
      )
      .run(updatedAt, normalized);
    if (Number(cleared.changes) !== 1) {
      throw new Error("engram_memory_space_not_found");
    }
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  const memory = getEngramMemorySettings(normalized, db);
  if (!memory) {
    throw new Error("engram_memory_space_not_found");
  }
  return memory;
}

export function setEngramMemoryHeldBackNotes(
  slug: string,
  notes: readonly EngramHeldBackNote[],
  now = Date.now(),
  db: DatabaseSync = getPlayerOneDb(),
): EngramMemorySettings {
  const normalized = requireNonEmpty(slug, "slug");
  const updatedAt = new Date(requireTimestamp(now, "now")).toISOString();
  const payload = notes.length > 0 ? JSON.stringify(notes) : null;
  db.exec("BEGIN IMMEDIATE");
  try {
    const updated = db
      .prepare(
        `UPDATE engram_memory_settings
            SET held_back_notes_json = ?, updated_at = ?
          WHERE slug = ?`,
      )
      .run(payload, updatedAt, normalized);
    if (Number(updated.changes) !== 1) {
      throw new Error("engram_memory_space_not_found");
    }
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  const memory = getEngramMemorySettings(normalized, db);
  if (!memory) {
    throw new Error("engram_memory_space_not_found");
  }
  return memory;
}

export function recordEngramFailureEpisode(
  params: {
    triggerQueueId: string;
    reason: string;
    status: "failed" | "timed_out";
    failure?: EngramFailureClassification;
    /**
     * What was still pending when the run reported completion, for a fault the
     * run accepted rather than one swept up after it. Recorded on the trigger's
     * own run rows so the fault is diagnosable from the database instead of
     * from the run's transcript on the instance (old tracker #644).
     */
    pendingSnapshotAfter?: readonly string[] | null;
    now?: number;
    cooldownMs?: number;
  },
  db: DatabaseSync = getPlayerOneDb(),
): {
  applied: boolean;
  faultedRunIds: string[];
  cancelledRunIds: string[];
  settings: EngramCoordinatorSettings;
  circuitTripped: boolean;
} {
  const triggerQueueId = requireNonEmpty(params.triggerQueueId, "trigger_queue_id");
  const reason = requireNonEmpty(params.reason, "failure_reason");
  const now = requireTimestamp(params.now ?? Date.now(), "now");
  let result: {
    applied: boolean;
    faultedRunIds: string[];
    cancelledRunIds: string[];
    settings: EngramCoordinatorSettings;
    circuitTripped: boolean;
  };
  db.exec("BEGIN IMMEDIATE");
  try {
    const active = db
      .prepare(
        `SELECT * FROM engram_queue
          WHERE status IN ('launching', 'running')
          ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, started_at, queued_at, id`,
      )
      .all() as QueueRow[];
    const trigger = active.find((item) => item.id === triggerQueueId);
    if (!trigger) {
      result = {
        applied: false,
        faultedRunIds: [],
        cancelledRunIds: [],
        settings: getEngramCoordinatorSettings(db),
        circuitTripped: false,
      };
      db.exec("COMMIT");
      return result;
    }

    const faulted = faultQueueRowInTransaction(
      trigger,
      reason,
      params.status,
      now,
      db,
      false,
      params.failure,
      // Only the TRIGGER's run gets the snapshot. The siblings cancelled below
      // did not report anything, so there is nothing true to record for them.
      params.pendingSnapshotAfter ?? null,
    );
    const episode = applyGlobalFailureInTransaction({ reason, now, cooldownMs: params.cooldownMs }, db);
    result = {
      applied: true,
      faultedRunIds: faulted.runIds,
      ...episode,
    };
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return result;
}

function recoverEngramRowsInTransaction(
  rows: readonly QueueRow[],
  now: number,
  currentOwner: string | null,
  db: DatabaseSync,
): EngramLeaseRecovery {
  const result: EngramLeaseRecovery = {
    requeuedQueueIds: [],
    faultedRunIds: [],
    orphanedQueueIds: [],
    failureEvents: [],
  };
  for (const queue of rows) {
    const foreignOwner = currentOwner !== null && queue.lease_owner !== currentOwner;
    const demonstrablyUnprepared =
      queue.status === "launching" && queue.session_key === null && queue.agent_run_id === null;
    if (demonstrablyUnprepared) {
      const reason = foreignOwner
        ? "Engram launch interrupted by gateway restart; queued again"
        : "Engram launch lease expired; queued again";
      const requeued = db
        .prepare(
          `UPDATE engram_queue
                SET status = 'queued', not_before_at = ?, started_at = NULL,
                    session_key = NULL, agent_run_id = NULL, pending_snapshot_json = '[]',
                    target_binding_json = NULL,
                    last_error = ?, lease_owner = NULL, lease_expires_at = NULL,
                    last_checkpoint_at = NULL, next_health_check_at = NULL,
                    health_check_deadline = NULL, updated_at = ?
              WHERE id = ? AND status = 'launching'`,
        )
        .run(now, reason, now, queue.id);
      if (Number(requeued.changes) !== 1) {
        throw new Error("engram_launch_recovery_lost");
      }
      result.requeuedQueueIds.push(queue.id);
      continue;
    }
    const ambiguousLaunch = queue.status === "launching";
    const reason = ambiguousLaunch
      ? foreignOwner
        ? "Prepared Engram launch interrupted by gateway restart"
        : "Prepared Engram launch lease expired before ownership was confirmed"
      : foreignOwner
        ? "Engram run interrupted by gateway restart"
        : "Engram run missed its health-check deadline";
    // Classified rather than left NULL, so the operator notice carries a
    // reason and a remediation. `system` always: a lease that expired is the
    // coordinator's problem, never the Memory Space's, and a `memory_space`
    // scope here would disable an innocent Space.
    const failure = engramRecoveredLeaseFailure({
      slug: queue.slug,
      foreignOwner,
      ambiguousLaunch,
      reason,
    });
    const faulted = faultQueueRowInTransaction(
      queue,
      reason,
      foreignOwner ? "failed" : "timed_out",
      now,
      db,
      false,
      failure,
    );
    result.faultedRunIds.push(...faulted.runIds);
    if (faulted.orphaned) {
      result.orphanedQueueIds.push(queue.id);
    }
    result.failureEvents.push({
      slug: queue.slug,
      reason,
      runId: faulted.runIds[0] ?? null,
      failure,
    });
  }
  return result;
}

function recordRecoveredFailureEpisodeInTransaction(
  recovery: EngramLeaseRecovery,
  reason: string,
  now: number,
  db: DatabaseSync,
): void {
  if (recovery.failureEvents.length === 0) {
    return;
  }
  const cancellationReason = `Cancelled because recovered Engram state triggered the global safety cooldown: ${reason}`;
  const remainingActive = db
    .prepare(
      `SELECT * FROM engram_queue
        WHERE status IN ('launching', 'running')
        ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, started_at, queued_at, id`,
    )
    .all() as QueueRow[];
  for (const queue of remainingActive) {
    cancelQueueRowInTransaction(queue, cancellationReason, now, db);
  }
  recordEngramSuspiciousFailureInTransaction({ reason, now }, db);
}

export function recoverEngramLeases(
  currentOwner: string,
  now = Date.now(),
  db: DatabaseSync = getPlayerOneDb(),
): EngramLeaseRecovery {
  const owner = requireNonEmpty(currentOwner, "lease_owner");
  let result: EngramLeaseRecovery;
  db.exec("BEGIN IMMEDIATE");
  try {
    const stale = db
      .prepare(
        `SELECT * FROM engram_queue
          WHERE status IN ('launching', 'running')
            AND (lease_owner IS NULL OR lease_owner <> ?
              OR lease_expires_at IS NULL OR lease_expires_at <= ?)
          ORDER BY COALESCE(lease_expires_at, 0), id`,
      )
      .all(owner, now) as QueueRow[];
    result = recoverEngramRowsInTransaction(stale, now, owner, db);
    const failureReason =
      result.failureEvents.length === 1
        ? result.failureEvents[0].reason
        : `${result.failureEvents.length} Engram runs were interrupted by gateway recovery.`;
    recordRecoveredFailureEpisodeInTransaction(result, failureReason, now, db);
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return result;
}

export function recoverExpiredEngramLeases(
  now = Date.now(),
  db: DatabaseSync = getPlayerOneDb(),
  currentOwner: string | null = null,
): EngramLeaseRecovery {
  let result: EngramLeaseRecovery;
  db.exec("BEGIN IMMEDIATE");
  try {
    const expired = db
      .prepare(
        `SELECT * FROM engram_queue
          WHERE status IN ('launching', 'running')
            AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
          ORDER BY lease_expires_at, id`,
      )
      .all(now) as QueueRow[];
    // The owner matters. Passing null made `foreignOwner` permanently false, so
    // a row left behind by a previous runtime process was reported as this
    // coordinator's own missed deadline (old tracker #627).
    result = recoverEngramRowsInTransaction(expired, now, currentOwner, db);
    const failureReason =
      result.failureEvents.length === 1
        ? result.failureEvents[0].reason
        : `${result.failureEvents.length} Engram runs missed their lease or health-check deadline.`;
    recordRecoveredFailureEpisodeInTransaction(result, failureReason, now, db);
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return result;
}

export function recoverExpiredEngramLaunches(
  now = Date.now(),
  db: DatabaseSync = getPlayerOneDb(),
): EngramLeaseRecovery {
  let result: EngramLeaseRecovery;
  db.exec("BEGIN IMMEDIATE");
  try {
    const expired = db
      .prepare(
        `SELECT * FROM engram_queue
          WHERE status = 'launching'
            AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
          ORDER BY lease_expires_at, id`,
      )
      .all(now) as QueueRow[];
    result = recoverEngramRowsInTransaction(expired, now, null, db);
    const failureReason =
      result.failureEvents.length === 1
        ? result.failureEvents[0].reason
        : `${result.failureEvents.length} prepared Engram launches expired before ownership was confirmed.`;
    recordRecoveredFailureEpisodeInTransaction(result, failureReason, now, db);
    db.exec("COMMIT");
  } catch (error) {
    rollback(db, error);
  }
  return result;
}

export function listTimedOutEngramQueueItems(now = Date.now(), db: DatabaseSync = getPlayerOneDb()): EngramQueueItem[] {
  return (
    db
      .prepare(
        `SELECT * FROM engram_queue
          WHERE status IN ('launching', 'running')
            AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
          ORDER BY lease_expires_at, id`,
      )
      .all(now) as QueueRow[]
  ).map(queueFromRow);
}

export function cancelQueuedEngramById(queueId: string, db: DatabaseSync = getPlayerOneDb()): boolean {
  const id = requireNonEmpty(queueId, "queue_id");
  return db.prepare("DELETE FROM engram_queue WHERE id = ? AND status = 'queued'").run(id).changes > 0;
}
