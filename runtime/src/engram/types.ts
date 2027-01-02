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
export type EngramRunTerminalStatus = Exclude<EngramRunStatus, "running">;

export const ENGRAM_RUN_DETAIL_HISTORY_LIMIT = 200;
export const ENGRAM_RUN_DAILY_HISTORY_LIMIT = 200;
export const ENGRAM_DEFAULT_THRESHOLD_FILES = 15;
export const ENGRAM_DEFAULT_THRESHOLD_MINUTES = 48 * 60;
/** The timer path waits for this many inbox files (or the space's own file threshold, if lower). */
export const ENGRAM_TIMER_MIN_INBOX_FILES = 5;
/** A space with fewer inbox files than the timer floor still sleeps once its anchor is this old. */
export const ENGRAM_TIMER_STALE_MINUTES = 7 * 24 * 60;
export const ENGRAM_BASELINE_MAINTENANCE_RECHECK_MS = 24 * 60 * 60 * 1_000;

export type EngramBaselineMaintenanceStatus = "healthy" | "repaired" | "deferred" | "unsupported" | "failed";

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

export type EngramHeldBackNote = {
  /** Path-free filename of the note that was held back. */
  name: string;
  /** Target-relative path where the original note is kept unindexed (under held-back/). */
  path: string;
  /** Plain-language reason the note was held back. */
  reason: string;
  /** ISO 8601 timestamp when the note was set aside. */
  heldAt: string;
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
  faultScope: EngramFailureScope | null;
  faultPermanence: EngramFailurePermanence | null;
  faultCategory: string | null;
  faultCode: string | null;
  /**
   * This Memory Space's own safety cooldown (epoch ms), set when one of its
   * runs ends with a fault confined to it that is not certainly permanent,
   * including a run that ended without verified completion
   * (old tracker #710, #775). Only this space waits; the coordinator's
   * global cooldown is untouched.
   */
  cooldownUntil: number | null;
  /**
   * The failure signature (`category/code`) of this Space's latest park, and
   * when it happened. Together they are this Space's entry in the systemic
   * counter: enough distinct Spaces with the same signature inside the window
   * pause sleep everywhere (#775). Cleared by a useful run of this Space and
   * by the operator's cooldown clear.
   */
  parkSignature: string | null;
  parkedAt: number | null;
  /** Parks in a row without a useful run between them; drives the backoff. */
  consecutiveParks: number;
  successfulRunsSinceCleanup: number;
  lastCleanupAttemptAt: string | null;
  lastCleanupCompletedAt: string | null;
  /** Cleared only by a positively attested, admitted initial cleanup. */
  initialCleanupPending: boolean;
  /** Last structural baseline version applied successfully. */
  baselineMaintenanceVersion: number;
  /** Last structural baseline version attempted, including deferred attempts. */
  baselineCheckedVersion: number;
  baselineMemoryId: string | null;
  baselineBindingVersion: number | null;
  baselineRootFingerprint: string | null;
  baselineCheckedAt: string | null;
  baselineNextCheckAt: number | null;
  baselineStatus: EngramBaselineMaintenanceStatus | null;
  baselineCode: string | null;
  baselineReason: string | null;
  /** Notes set aside out of the inbox because they are unsafe to index; sleep continues for the rest. */
  heldBackNotes: EngramHeldBackNote[];
  /** True only while sleep is switched off because a permanent fault disabled it; cleared by any operator sleep toggle. */
  sleepDisabledByFault: boolean;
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
  memoryId?: string;
  bindingVersion?: number;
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

export type EngramPendingInboxEntry = {
  /** Path-free direct child filename inside the inbox directory. */
  name: string;
  /** Physical file size captured by the pending scan. */
  sizeBytes: number;
};

export type EngramPendingWork = {
  hasWork: boolean;
  inboxFiles: number;
  pendingKeys: string[];
  hasZoneWork: boolean;
  cleanupHasContent?: boolean;
  /** Optional per-file inbox sizes captured by the pending walk, for byte-bounded admission. */
  inboxEntries?: EngramPendingInboxEntry[];
  /** Total pending inbox count before batch admission trimmed the run's set. */
  totalPendingInboxFiles?: number;
};

export const ENGRAM_FAILURE_SCOPES = ["memory_space", "system"] as const;
export type EngramFailureScope = (typeof ENGRAM_FAILURE_SCOPES)[number];

export const ENGRAM_FAILURE_PERMANENCE = ["permanent", "transient", "unknown"] as const;
export type EngramFailurePermanence = (typeof ENGRAM_FAILURE_PERMANENCE)[number];

/**
 * A failure classification supplied at the boundary that detected the fault.
 * Only a Memory-Space-scoped value may bypass the coordinator's global safety
 * circuit: a permanent one disables that Space, a transient or unknown one
 * parks it, and enough Spaces parked the same way are global again (#775).
 */
export type EngramFailureClassification = {
  scope: EngramFailureScope;
  permanence: EngramFailurePermanence;
  category: string;
  code: string;
  reason: string;
  remediation: string;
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
  /** False only for compatibility fallback zones. Missing means explicit for old bindings. */
  zoneRootsExplicit?: boolean;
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
  /** Runtime tool-call identity used to bind transcript persistence to this completion. */
  toolCallId?: string;
  summary?: Record<string, unknown>;
  /** Optional result of maintenance injected into this same admitted-work run. */
  cleanupCompleted?: boolean;
  /** Untrusted tool input listing admitted inbox notes set aside under held-back/ as unsafe to index. */
  heldBack?: unknown;
  /** Untrusted tool input. The coordinator validates it before choosing a failure scope. */
  failure?: unknown;
  /** Legacy/unclassified failure input. It always takes the cautious global path. */
  error?: string;
};

export type EngramSleepCompletionResult = EngramSleepCompletionRetryFields & {
  slug: string;
  status: "completed" | "partial" | "faulted" | "rejected" | "retry";
  pendingBefore: number;
  pendingAfter: number | null;
  message: string;
  cleanupCompleted?: boolean;
  heldBackNotes?: EngramHeldBackNote[];
  failure?: EngramFailureClassification;
};

export type EngramSleepCheckpointInput = {
  caller: EngramCallerContext;
  message?: string;
};

export type EngramSleepCheckpointResult =
  | {
      slug: string;
      status: "recorded";
      checkpointedAt: number;
      nextHealthCheckAt: number;
    }
  | {
      slug: string;
      status: "not_due";
      nextHealthCheckAt: number;
    };

export type EngramSleepTriggerInput = {
  slug: string;
};

/** What a coordinator-side Memory Space deletion actually settled. */
export type EngramMemoryDeletion = {
  slug: string;
  memorySettingsDeleted: boolean;
  queueItemSettled: boolean;
  cancelledRunId: string | null;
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
  /** True when the manual trigger re-enabled a Space that a permanent fault had switched off. */
  reenabled?: boolean;
};

export type EngramMemoryQueueState = Pick<
  EngramQueueItem,
  "id" | "triggerKind" | "reason" | "status" | "queuedAt" | "notBeforeAt" | "startedAt" | "sessionKey" | "agentRunId"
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
  failureEvents: Array<{
    slug: string;
    reason: string;
    runId: string | null;
    /** Classified so the operator notice carries a reason and a remediation. */
    failure?: EngramFailureClassification;
  }>;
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
  targetBinding: EngramTargetBinding | null;
  pendingBefore: number;
  pendingAfter: number | null;
  inboxItemsAdmitted: string[];
  inboxItemsCleared: string[] | null;
  inboxItemsRemaining: string[] | null;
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
  maintainBaseline?: (
    slug: string,
    expectedIdentity?: import("../memory-spaces/provider.js").MemorySpaceBaselineExpectedIdentity,
  ) =>
    | import("../memory-spaces/provider.js").MemorySpaceBaselineMaintenanceResult
    | null
    | Promise<import("../memory-spaces/provider.js").MemorySpaceBaselineMaintenanceResult | null>;
  resolveTargetBinding: (slug: string) => EngramTargetBinding | Promise<EngramTargetBinding>;
  /**
   * `signal` stops the check between entries (the scan's deadline); only the
   * check without a binding reads it. `admittedPendingKeys` are the keys a run
   * was admitted for, at its completion: each one still pending is reported
   * however many entries its inbox or zone holds (`MemorySpacePendingOptions`).
   */
  inspectPending: (
    slug: string,
    targetBinding?: EngramTargetBinding,
    options?: { signal?: AbortSignal; admittedPendingKeys?: readonly string[] },
  ) => EngramPendingWork | Promise<EngramPendingWork>;
  launch: (request: EngramLaunchRequest) => Promise<{ agentRunId: string }>;
  /**
   * One-shot follow-up turn when a sleep run finishes cleanly without calling
   * `memory_system_sleep_complete`, nudging it to confirm completion before
   * parking the Space (T-1213).
   */
  nudgeCompletion?: (params: {
    slug: string;
    sessionKey: string;
    idempotencyKey: string;
    /** Opaque single-use coordinator authority for the follow-up turn. */
    admission: object;
  }) => Promise<{ agentRunId: string }>;
  /**
   * Move one admitted inbox item out of the Fold-indexed inbox into the
   * unindexed `held-back/` folder when a run refuses it for safety (T-1213).
   */
  setAsideInboxItem?: (params: {
    slug: string;
    targetBinding: EngramTargetBinding;
    inboxFileName: string;
  }) => Promise<{ name: string; path: string }>;
  /**
   * Return which recorded `held-back/<name>` paths still exist on disk so
   * cleared or moved notes drop off the dashboard card automatically.
   */
  existingHeldBackPaths?: (slug: string, paths: readonly string[]) => Promise<string[]>;
  injectHealthCheck: (params: {
    sessionKey: string;
    idempotencyKey: string;
    message: string;
    /** Opaque authority for this exact coordinator health input. */
    admission: object;
  }) => Promise<{ inputId: string }>;
  /**
   * When the run's session last wrote anything, as epoch milliseconds, or null
   * when it has no record. The liveness signal for a run whose health check
   * went unanswered (old tracker #627): a session that is still writing is
   * alive whether or not the typed probe ever reached it.
   */
  sessionActivityAt: (sessionKey: string) => Promise<number | null>;
  waitForRun: (
    agentRunId: string,
    timeoutMs: number,
  ) => Promise<{
    status: "ok" | "error" | "timeout";
    error?: string;
    waitExpired?: boolean;
  }>;
};

export type EngramOperatorFaultNotice =
  | {
      kind: "global_fault";
      slug: string;
      reason: string;
      cooldownUntil: number | null;
      consecutiveFailures: number;
      globallyDisabled: boolean;
      failure?: EngramFailureClassification;
    }
  | {
      kind: "memory_fault";
      slug: string;
      reason: string;
      faultAt: number;
      scope: "memory_space";
      permanence: "permanent";
      category: string;
      code: string;
      remediation: string;
    }
  | {
      /**
       * One Memory Space parked after a fault confined to it that is not
       * certainly permanent (#710, #775). Only this space waits.
       */
      kind: "memory_cooldown";
      slug: string;
      reason: string;
      cooldownUntil: number;
      failure: EngramFailureClassification;
      /** This park's place in the Space's run of parks; 2 and up means backoff. */
      consecutiveParks: number;
      /** Distinct Spaces parked with this signature inside the window, this one included. */
      sameFailureSpaces: number;
      /** How many distinct Spaces failing the same way pause sleep everywhere. */
      systemicLimit: number;
      /** Distinct Spaces parked for any reason inside the window, this one included. */
      parkedSpaces: number;
      /** How many distinct Spaces parked for any reason pause sleep everywhere. */
      anyFailureLimit: number;
      /** How far back a park still counts towards those limits. */
      windowMs: number;
    }
  | {
      /**
       * Enough distinct Memory Spaces were parked inside the window that the
       * fault is treated as shared, and sleep is paused for every Space
       * (#775): four with the same signature, or six whatever their
       * signatures.
       */
      kind: "systemic_fault";
      basis: "same_failure" | "mixed_failures";
      /** The Space whose failure reached the limit. */
      slug: string;
      reason: string;
      /** The shared signature; null when the Spaces failed in different ways. */
      signature: string | null;
      spaces: Array<{ slug: string; signature: string }>;
      windowMs: number;
      cooldownUntil: number | null;
      consecutiveFailures: number;
      globallyDisabled: boolean;
      failure: EngramFailureClassification;
    }
  | {
      kind: "coordinator_fault";
      reason: string;
      retryAt: number;
    }
  | {
      /**
       * A Memory Space's baseline check found something the operator has to
       * resolve that does not stop it sleeping, such as notes in an old inbox
       * folder it could not admit (old tracker #900). Sent once when the
       * finding appears; it clears on the first check that no longer finds it.
       */
      kind: "memory_advisory";
      slug: string;
      code: string;
      reason: string;
    }
  | {
      /**
       * A Memory Space whose pending-work check has outlasted its deadline on
       * `PENDING_SCAN_DEFERRAL_NOTICE_SCANS` scans in a row, so it has not
       * slept since, although Sleep shows as on (pending-scan.ts). Sent once
       * per run of deferrals; the first check that completes ends the run.
       */
      kind: "memory_scan_deferred";
      slug: string;
      deferredScans: number;
      timeoutMs: number;
    };

/** A Memory Space check that last failed. Sleep runs wait for one that succeeds; memory search does not use it. */
export type EngramInventoryCheck = {
  /** `slow`: it only took too long, for less than an hour so far. `failing`: any other failure, or an hour of them. */
  state: "slow" | "failing";
  /** Epoch ms of the next try, or null when none is set. */
  nextTryAt: number | null;
  /** A try is under way now. */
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
  | "faultScope"
  | "faultPermanence"
  | "faultCategory"
  | "faultCode"
  | "cooldownUntil"
  | "parkSignature"
  | "parkedAt"
  | "consecutiveParks"
  | "successfulRunsSinceCleanup"
  | "lastCleanupAttemptAt"
  | "lastCleanupCompletedAt"
  | "heldBackNotes"
  | "sleepDisabledByFault"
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

type EngramSleepCompletionRetryFields = {
  remainingInboxPaths?: string[];
};
