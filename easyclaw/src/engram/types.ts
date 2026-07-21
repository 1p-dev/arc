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
  /** Opaque, single-use coordinator authority. It must never cross an RPC body. */
  admission: object;
};

export type EngramRuntimeAdapter = {
  listMemorySpaces: () => EngramLegacyMemorySpace[] | Promise<EngramLegacyMemorySpace[]>;
  inspectPending: (slug: string) => EngramPendingWork | Promise<EngramPendingWork>;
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
  notifyFault?: (params: {
    slug: string;
    reason: string;
    cooldownUntil: number | null;
    consecutiveFailures: number;
    globallyDisabled: boolean;
  }) => void | Promise<void>;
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
