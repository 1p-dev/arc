import type { GatewayClient } from "./client";

export type EngramTriggerKind = "automatic" | "manual";
export type EngramQueueReason = "files" | "minutes" | "zone" | "manual";
export type EngramFailureScope = "memory_space" | "system";
export type EngramFailurePermanence = "permanent" | "transient" | "unknown";
export type EngramRunStatus =
  | "running"
  | "completed"
  | "partial"
  | "faulted"
  | "failed"
  | "timed_out"
  | "cancelled";
export type EngramRunTerminalStatus = Exclude<EngramRunStatus, "running">;

export type EngramCoordinatorSettings = {
  enabled: boolean;
  operatorPaused: boolean;
  maxConcurrent: number;
  scanIntervalSeconds: number;
  minStartIntervalMinutes: number;
  healthCheckIntervalMinutes: number;
  healthReplyMinutes: number;
  pauseOnResourcePressure: boolean;
  pauseOnLowCapacity: boolean;
  capacityReservePercent: number;
  cooldownUntil: number | null;
  consecutiveFailures: number;
  lastFailureAt: number | null;
  lastFailureReason: string | null;
  circuitDisabledAt: number | null;
  circuitDisabledReason: string | null;
  probationAfterAt: number | null;
  updatedAt: string;
};

export type EngramMemorySpaceSnapshot = {
  slug: string;
  title: string | null;
  sleepEnabled: boolean;
  thresholdFiles: number;
  thresholdMinutes: number;
  discoveredAt: string | null;
  lastSleepAt: string | null;
  lastStartedAt: string | null;
  faultAt: string | null;
  faultReason: string | null;
  faultScope: EngramFailureScope | null;
  faultPermanence: EngramFailurePermanence | null;
  faultCategory: string | null;
  faultCode: string | null;
  /**
   * This Space's own pause after a failure confined to it (#710, #775):
   * until when, the failure's `category/code`, when it was paused and how
   * many times in a row. Optional because an older runtime omits them.
   */
  cooldownUntil?: number | null;
  parkSignature?: string | null;
  parkedAt?: number | null;
  consecutiveParks?: number;
  successfulRunsSinceCleanup: number;
  lastCleanupAttemptAt: string | null;
  lastCleanupCompletedAt: string | null;
  queueStatus: "queued" | "launching" | "running" | null;
};

/** A Memory Space check that last failed (`EngramInventoryCheck`, runtime/src/engram/types.ts). */
export type EngramInventoryCheck = {
  /** `slow`: it only took too long, for less than an hour so far. `failing`: any other failure, or an hour of them. */
  state: "slow" | "failing";
  nextTryAt: number | null;
  running: boolean;
};

export type EngramDispatchPause = {
  paused: boolean;
  code:
    | "disabled"
    | "operator_paused"
    | "startup_grace"
    | "provider_unavailable"
    | "cooldown"
    | "circuit_disabled"
    | "resource_pressure"
    | "low_capacity"
    | "runtime_unavailable"
    | null;
  reason: string | null;
  /** Set only while a failed Memory Space check is what pauses sleep, not the runtime itself. */
  check?: EngramInventoryCheck;
};

export type EngramPage<T> = {
  items: T[];
  total: number;
  hasMore: boolean;
  limit: number;
  offset: number;
};

export type EngramCoordinatorSnapshot = {
  settings: EngramCoordinatorSettings;
  circuit: Pick<
    EngramCoordinatorSettings,
    | "cooldownUntil"
    | "consecutiveFailures"
    | "lastFailureAt"
    | "lastFailureReason"
    | "circuitDisabledAt"
    | "circuitDisabledReason"
    | "probationAfterAt"
  >;
  pause: EngramDispatchPause;
  activeCount: number;
  queuedCount: number;
  lastScanAt: number | null;
  nextScanAt: number | null;
  memorySpaces: EngramPage<EngramMemorySpaceSnapshot>;
};

export type EngramQueueItem = {
  id: string;
  slug: string;
  triggerKind: EngramTriggerKind;
  reason: EngramQueueReason;
  priority: number;
  status: "queued" | "launching" | "running";
  queuedAt: number;
  notBeforeAt: number;
  startedAt: number | null;
  sessionKey: string | null;
  agentRunId: string | null;
  pendingSnapshot: string[];
  lastError: string | null;
  attempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  lastCheckpointAt: number | null;
  nextHealthCheckAt: number | null;
  healthCheckDeadline: number | null;
  updatedAt: number;
};

export type EngramRun = {
  id: string;
  queueId: string | null;
  slug: string;
  triggerKind: EngramTriggerKind;
  reason: EngramQueueReason;
  status: EngramRunStatus;
  queuedAt: number;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  sessionKey: string;
  agentRunId: string | null;
  pendingBefore: number;
  pendingAfter: number | null;
  inboxItemsAdmitted: string[];
  inboxItemsRemaining: string[] | null;
  inboxItemsCleared: string[] | null;
  organizeOnceItemsAdmitted: string[];
  organizeOnceItemsCleared: string[] | null;
  cleanupPendingBefore: boolean;
  cleanupPendingAfter: boolean | null;
  cleanupCompleted: boolean | null;
  summary: Record<string, unknown> | null;
  error: string | null;
  failureScope: EngramFailureScope | null;
  failurePermanence: EngramFailurePermanence | null;
  failureCategory: string | null;
  failureCode: string | null;
};

export type EngramRunDailySummary = {
  date: string;
  runs: number;
  inboxItemsAdmitted: number;
  inboxItemsCleared: number;
  totalDurationMs: number;
  averageDurationMs: number;
  maxDurationMs: number;
  terminalStatusCounts: Record<EngramRunTerminalStatus, number>;
  latestFinishedAt: number;
};

export type EngramRunHistoryPage = EngramPage<EngramRun> & {
  daily: EngramRunDailySummary[];
};

export type EngramCoordinatorSettingsPatch = Partial<
  Pick<
    EngramCoordinatorSettings,
    | "enabled"
    | "operatorPaused"
    | "maxConcurrent"
    | "scanIntervalSeconds"
    | "minStartIntervalMinutes"
    | "pauseOnResourcePressure"
    | "pauseOnLowCapacity"
    | "capacityReservePercent"
  >
>;

export type EngramMemorySettingsPatch = Partial<
  Pick<EngramMemorySpaceSnapshot, "sleepEnabled" | "thresholdFiles" | "thresholdMinutes">
>;

async function payload<T>(
  gateway: GatewayClient,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  const response = await gateway.request(method, params);
  if (!response.ok || response.payload === undefined) {
    throw new Error(response.error?.message ?? `${method} failed`);
  }
  return response.payload as T;
}

async function mutate(
  gateway: GatewayClient,
  method: string,
  params: Record<string, unknown>,
): Promise<void> {
  const response = await gateway.request(method, params);
  if (!response.ok) throw new Error(response.error?.message ?? `${method} failed`);
}

export function getEngramCoordinatorStatus(
  gateway: GatewayClient,
  options: { memoryLimit?: number; memoryOffset?: number } = {},
): Promise<EngramCoordinatorSnapshot> {
  return payload(gateway, "engram.coordinator.status", options);
}

export function updateEngramCoordinatorSettings(
  gateway: GatewayClient,
  patch: EngramCoordinatorSettingsPatch,
): Promise<void> {
  return mutate(gateway, "engram.coordinator.settings.update", { patch });
}

export function clearEngramCooldown(gateway: GatewayClient): Promise<void> {
  return mutate(gateway, "engram.coordinator.cooldown.clear", {});
}

/** Lifts one paused Memory Space early; the global cooldown clear lifts them all. */
export function resumeEngramMemorySpace(gateway: GatewayClient, slug: string): Promise<void> {
  return mutate(gateway, "engram.memory.cooldown.clear", { slug });
}

export function reenableEngram(gateway: GatewayClient): Promise<void> {
  return mutate(gateway, "engram.coordinator.reenable", {});
}

export function updateEngramMemorySettings(
  gateway: GatewayClient,
  slug: string,
  patch: EngramMemorySettingsPatch,
): Promise<void> {
  return mutate(gateway, "engram.memory.settings.update", { slug, patch });
}

export function listEngramQueue(
  gateway: GatewayClient,
  options: { limit?: number; offset?: number } = {},
): Promise<EngramPage<EngramQueueItem>> {
  return payload(gateway, "engram.queue.list", options);
}

export function cancelEngramQueueItem(gateway: GatewayClient, id: string): Promise<void> {
  return mutate(gateway, "engram.queue.cancel", { id });
}

export function listEngramRuns(
  gateway: GatewayClient,
  options: { limit?: number; offset?: number; slug?: string } = {},
): Promise<EngramRunHistoryPage> {
  return payload(gateway, "engram.runs.list", options);
}

export function triggerEngram(gateway: GatewayClient, slug: string): Promise<void> {
  return mutate(gateway, "engram.trigger", { slug });
}
