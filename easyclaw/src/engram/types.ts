export const ENGRAM_TRIGGER_KINDS = ["automatic", "manual"] as const;
export type EngramTriggerKind = (typeof ENGRAM_TRIGGER_KINDS)[number];

export const ENGRAM_REASONS = ["files", "minutes", "zone", "manual"] as const;
export type EngramQueueReason = (typeof ENGRAM_REASONS)[number];

export const ENGRAM_RUN_STATUSES = [
  "running",
  "completed",
  "partial",
  "faulted",
  "failed",
  "timed_out",
  "cancelled",
] as const;
export type EngramRunStatus = (typeof ENGRAM_RUN_STATUSES)[number];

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

export type EngramMemorySettings = {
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
  migratedAt: string;
  updatedAt: string;
};

export type EngramMemorySettingsPatch = Partial<
  Pick<EngramMemorySettings, "sleepEnabled" | "thresholdFiles" | "thresholdMinutes">
>;

export type EngramCoordinatorStatusInput = {
  memoryLimit?: number;
  memoryOffset?: number;
};

export type EngramLegacyMemorySpace = {
  slug: string;
  title?: string | null;
  sleepEnabled: boolean;
  thresholdFiles: number;
  thresholdMinutes: number;
  createdAt?: string | null;
  lastSleepAt?: string | null;
  lastStartedAt?: string | null;
  faultAt?: string | null;
  faultReason?: string | null;
};

export type EngramPendingWork = {
  hasWork: boolean;
  inboxFiles: number;
  pendingKeys: string[];
  hasZoneWork: boolean;
};

/**
 * Durable identity for the exact Memory Space instance admitted to a sleep
 * run. It deliberately contains no host filesystem path.
 */
export type EngramTargetBinding = {
  memoryId: string;
  bindingVersion: number;
  rootFingerprint: string;
  workspaceId: string;
  basePath: string | null;
  foldSourceId: string | null;
  foldProjectSlug: string | null;
  foldProjectId: string | null;
  foldEndpointUrl: string | null;
  layout: "legacy" | "two-zone";
  /** Target-relative root that Fold indexes (`.` for legacy, `memory` normally). */
  indexedRoot: string;
  /** Frozen target-relative roots owned by nested Memory Spaces. */
  excludedRoots: string[];
  /** Frozen, indexed-root-relative mutation policy for this exact run. */
  zones: Array<{
    path: string;
    policy: "curated" | "organize-once" | "sharded" | "untouched";
  }>;
};

export type EngramCallerContext = {
  agentId?: string;
  sessionKey?: string;
};

export type EngramActiveTarget = {
  slug: string;
  sessionKey: string;
  targetBinding: EngramTargetBinding;
  pendingSnapshot: string[];
};

export type EngramOperationLease = {
  id: string;
  target: EngramActiveTarget;
};

export type EngramSleepCompletionInput = {
  caller: EngramCallerContext;
  summary?: Record<string, unknown>;
  error?: string;
};

export type EngramSleepCompletionResult = {
  slug: string;
  status: "completed" | "partial" | "faulted" | "rejected";
  pendingBefore: number;
  pendingAfter: number | null;
  message: string;
};

export type EngramSleepCheckpointInput = {
  caller: EngramCallerContext;
  message?: string;
};

export type EngramSleepCheckpointResult = {
  slug: string;
  status: "recorded";
  checkpointedAt: number;
  nextHealthCheckAt: number;
};

export type EngramSleepTriggerInput = {
  slug: string;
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
  targetBinding: EngramTargetBinding | null;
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

export type EngramSleepTriggerResult = {
  queueId: string;
  slug: string;
  status: EngramQueueItem["status"];
  queuedAt: number;
  sessionKey: string | null;
};

export type EngramMemoryQueueState = Pick<
  EngramQueueItem,
  | "id"
  | "triggerKind"
  | "reason"
  | "status"
  | "queuedAt"
  | "notBeforeAt"
  | "startedAt"
  | "sessionKey"
  | "agentRunId"
>;

export type EngramMemoryCoordinatorState = {
  settings: EngramMemorySettings;
  queue: EngramMemoryQueueState | null;
};

export type EngramPage<T> = {
  items: T[];
  total: number;
  hasMore: boolean;
  limit: number;
  offset: number;
};

export type EngramLeaseRecovery = {
  requeuedQueueIds: string[];
  faultedRunIds: string[];
  orphanedQueueIds: string[];
  failureEvents: Array<{ slug: string; reason: string; runId: string | null }>;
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
  sessionKey: string;
  agentRunId: string | null;
  targetBinding: EngramTargetBinding | null;
  pendingBefore: number;
  pendingAfter: number | null;
  summary: Record<string, unknown> | null;
  error: string | null;
};

export type EngramLaunchRequest = {
  slug: string;
  sessionKey: string;
  triggerKind: EngramTriggerKind;
  reason: EngramQueueReason;
  pending: EngramPendingWork;
  targetBinding: EngramTargetBinding;
  /** Opaque, single-use coordinator authority. It must never cross an RPC body. */
  admission: object;
};

export type EngramRuntimeAdapter = {
  listMemorySpaces: () => EngramLegacyMemorySpace[] | Promise<EngramLegacyMemorySpace[]>;
  resolveTargetBinding: (
    slug: string,
  ) => EngramTargetBinding | Promise<EngramTargetBinding>;
  inspectPending: (
    slug: string,
    targetBinding?: EngramTargetBinding,
  ) => EngramPendingWork | Promise<EngramPendingWork>;
  launch: (request: EngramLaunchRequest) => Promise<{ agentRunId: string }>;
  injectHealthCheck: (params: {
    sessionKey: string;
    idempotencyKey: string;
    message: string;
    /** Opaque authority for this exact coordinator health input. */
    admission: object;
  }) => Promise<{ inputId: string }>;
  waitForRun: (
    agentRunId: string,
    timeoutMs: number,
  ) => Promise<{ status: "ok" | "error" | "timeout"; error?: string }>;
};

export type EngramOperatorFaultNotice =
  | {
      kind: "global_fault";
      slug: string;
      reason: string;
      cooldownUntil: number | null;
      consecutiveFailures: number;
      globallyDisabled: boolean;
    }
  | {
      kind: "memory_fault";
      slug: string;
      reason: string;
      faultAt: number;
    }
  | {
      kind: "coordinator_fault";
      reason: string;
      retryAt: number;
    };

export type EngramDispatchPause = {
  paused: boolean;
  code:
    | "disabled"
    | "operator_paused"
    | "cooldown"
    | "circuit_disabled"
    | "resource_pressure"
    | "low_capacity"
    | "runtime_unavailable"
    | null;
  reason: string | null;
};

export type EngramCircuitSnapshot = Pick<
  EngramCoordinatorSettings,
  | "cooldownUntil"
  | "consecutiveFailures"
  | "lastFailureAt"
  | "lastFailureReason"
  | "circuitDisabledAt"
  | "circuitDisabledReason"
  | "probationAfterAt"
>;

export type EngramMemorySpaceSnapshot = Pick<
  EngramMemorySettings,
  | "slug"
  | "title"
  | "sleepEnabled"
  | "thresholdFiles"
  | "thresholdMinutes"
  | "discoveredAt"
  | "lastSleepAt"
  | "lastStartedAt"
  | "faultAt"
  | "faultReason"
> & {
  queueStatus: EngramQueueItem["status"] | null;
};

export type EngramCoordinatorSnapshot = {
  settings: EngramCoordinatorSettings;
  circuit: EngramCircuitSnapshot;
  pause: EngramDispatchPause;
  activeCount: number;
  queuedCount: number;
  lastScanAt: number | null;
  nextScanAt: number | null;
  memorySpaces: EngramPage<EngramMemorySpaceSnapshot>;
};
