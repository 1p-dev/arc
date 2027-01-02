import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { withoutTurnUseScope } from "../agents/turn-use-scope.js";
import {
  isMaintenanceJobPaused,
  registerMaintenanceJob,
  type MaintenanceRunContext,
} from "../gateway/maintenance-scheduler.js";
import { ownRunFailureReason } from "../gateway/run-failure-reason.js";
import type { GatewayBroadcastFn } from "../gateway/server-broadcast.js";
import { type BackoffPolicy, computeBackoff } from "../infra/backoff.js";
import { runPeriodicTask } from "../infra/periodic-tasks.js";
import { invalidateProviderUsageSummaryCache } from "../infra/provider-usage.js";
import { getResourceGovernorStatus, type GovernorStatus } from "../infra/resource-governor.js";
import { getDiskSafeguardStatus } from "../infra/resource-monitor.js";
import { TimeoutError, withTimeout } from "../infra/timeout.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  MEMORY_SPACE_BASELINE_VERSION,
  MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY,
} from "../memory-spaces/provider.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { withoutPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { registerEngramCoreBridge, type RegisteredEngramCoreBridge } from "./adapter-registry.js";
import {
  createEngramContinuationAdmission,
  createEngramHealthAdmission,
  createEngramLaunchAdmission,
} from "./admission.js";
import {
  getEngramCapacityDecision,
  getEngramProviderReadinessDecision,
  getEngramRouteContextWindowTokens,
  type EngramCapacityDecision,
  type EngramProviderReadinessDecision,
} from "./capacity.js";
import {
  engramLaunchBindingChangedFailure,
  engramLaunchRefusedFailure,
  engramRunErroredFailure,
  engramRunSilentFailure,
  engramSuspiciousCompletionFailure,
  engramUnverifiedCompletionFailure,
  isParkableMemorySpaceFailure,
  isPermanentMemorySpaceFailure,
  parseEngramFailureClassification,
  parseEngramFailureFromError,
  unclassifiedEngramFailureReason,
} from "./failure-classification.js";
import { flushEngramFoldNotifications } from "./fold-notify.js";
import { ENGRAM_HELD_BACK_DIR } from "./mutation-policy.js";
import { inspectPendingWithinDeadline, PendingScanDeferrals, type PendingScanResult } from "./pending-scan.js";
import {
  ENGRAM_MINIMUM_START_INTERVAL_MINUTES,
  ENGRAM_RUN_IDLE_LIMIT_MS,
  ENGRAM_PERIODIC_CLEANUP_PENDING_KEY,
  evaluateAutomaticEngramCandidate,
  resolveEngramAdmissionBudget,
  selectEngramAdmissionBatch,
  verifiedEngramProgress,
  withRequiredInitialCleanup,
} from "./policy.js";
import { engramSleepSessionKey } from "./runtime-policy.js";
import { installEngramStateRevision, readEngramStateRevision } from "./state-revision.js";
import {
  ENGRAM_HEALTH_CHECK_INTERVAL_MINUTES,
  ENGRAM_SYSTEMIC_ANY_FAILURE_SPACE_LIMIT,
  ENGRAM_SYSTEMIC_FAILURE_SPACE_LIMIT,
  ENGRAM_SYSTEMIC_FAILURE_WINDOW_MS,
  adoptEngramContinuationRun,
  cancelActiveEngram,
  cancelQueuedEngramById,
  claimNextEngram,
  clearEngramCircuitCooldown,
  clearEngramMemorySpaceCooldown,
  countActiveEngrams,
  deleteEngramMemory,
  disableEngramMemoryAfterScanFailure,
  enqueueEngram,
  extendEngramHealthCheckDeadline,
  finishEngramRun,
  formatEngramMemorySpaceCooldownMessage,
  getActiveEngramBySession,
  getEngramCoordinatorSettings,
  getEngramMemorySettings,
  hasDueEngramWork,
  importLegacyEngramSettings,
  isEngramBaselineMaintenanceDue,
  listActiveEngramQueueItems,
  listEngramHealthChecksDue,
  listEngramMemorySettings,
  listEngramMemorySettingsForSlugs,
  listEngramMissedHealthChecks,
  listEngramQueue,
  listEngramQueueForSlugs,
  listEngramRuns,
  markEngramHealthCheckSent,
  markEngramRunning,
  prepareEngramLaunch,
  recordEngramBaselineMaintenance,
  recordEngramCheckpoint,
  recordEngramFailureEpisode,
  recordEngramMemorySpaceCooldown,
  recordEngramMemorySpaceScanCooldown,
  recordEngramProbationarySuccess,
  recordEngramSuspiciousFailure,
  recoverEngramLeases,
  recoverExpiredEngramLeases,
  reenableEngramCircuit,
  requeueActiveEngramsForShutdown,
  setEngramMemoryHeldBackNotes,
  syncEngramMemoryInventory,
  updateEngramCoordinatorSettings,
  updateEngramMemorySettings,
  type EngramMemoryParkCooldownProfile,
  type EngramMemorySpaceParkResult,
} from "./store.js";
import { sameEngramTargetBinding as sameTargetBinding } from "./target-binding.js";
import type {
  EngramCoordinatorSettings,
  EngramCoordinatorSnapshot,
  EngramCallerContext,
  EngramDispatchPause,
  EngramFailureClassification,
  EngramHeldBackNote,
  EngramLegacyMemorySpace,
  EngramMemoryCoordinatorState,
  EngramMemorySettings,
  EngramMemoryDeletion,
  EngramMemorySettingsPatch,
  EngramOperatorFaultNotice,
  EngramOperationLease,
  EngramPage,
  EngramQueueItem,
  EngramRun,
  EngramRunHistoryPage,
  EngramRuntimeAdapter,
  EngramSleepCheckpointInput,
  EngramSleepCheckpointResult,
  EngramSleepCompletionInput,
  EngramSleepCompletionResult,
  EngramSleepTriggerResult,
  EngramTargetBinding,
} from "./types.js";

const log = createSubsystemLogger("engram-coordinator");
const ENGRAM_AGENT_ID = "engram";
const COORDINATOR_TICK_MS = 5_000;
/**
 * The Memory Space scan's job on the gateway's maintenance scheduler, and the
 * name a blocked line gives it. The scan once rode the 5s dispatch tick as a
 * check of `nextScanAt`, on a bare `setInterval` the periodic seam never saw,
 * so its per-minute stall (one macrotask over every Memory Space's contracts,
 * inbox and zones) was reported with no name at all.
 */
const MEMORY_SPACE_SCAN_JOB = "engram-memory-scan";
const COORDINATOR_TICK_TASK = "engram-coordinator-tick";
const HEALTH_TICK_TASK = "engram-health-tick";
/**
 * How long one stretch of the scan may hold the loop before it yields a turn,
 * between two Memory Spaces. A Space's pending-work check reads through
 * fs/promises and yields on its own, but the inventory, the nested-root check
 * and the baseline around it are still synchronous, so the scan also yields
 * between Spaces.
 */
const MEMORY_SPACE_SCAN_SLICE_MS = 20;
const LAUNCH_LEASE_MS = 5 * 60_000;
const RUN_WATCH_POLL_MS = 30_000;
const CONTINUATION_ADOPTION_GRACE_MS = 250;
const CAPACITY_CACHE_MS = 30_000;
const PROVIDER_READINESS_CACHE_MS = 30_000;
const STARTUP_GRACE_MS = 5 * 60_000;
const HEALTH_CHECK_INJECTION_TIMEOUT_MS = 30_000;
const INVENTORY_SCAN_TIMEOUT_MS = 30_000;
/**
 * The wait after a failed inventory scan: 1, 2, 4, 8, 16 and 32 minutes, then
 * an hour. The first is the default scan interval, so retries never come more
 * often than healthy scans do, and a machine that stays too busy is back to
 * one scan an hour after the sixth retry. It was a flat hour, which kept sleep
 * paused, and the dashboard saying so, long after a busy boot had passed.
 */
const INVENTORY_SCAN_RETRY_POLICY: BackoffPolicy = {
  initialMs: 60_000,
  maxMs: 60 * 60_000,
  factor: 2,
  jitter: 0,
};
/** How long checks may only be slow before the status calls them failing. */
const INVENTORY_SCAN_SLOW_LIMIT_MS = 60 * 60_000;
/** At most one failed-inventory notice in this long, however often scans fail and recover. */
const INVENTORY_SCAN_NOTICE_INTERVAL_MS = 60 * 60_000;
/** Logged when an inventory scan succeeds after one or more failed. */
const INVENTORY_SCAN_RECOVERED_EVENT = "engram-inventory-scan-recovered";
const BASELINE_MAINTENANCE_TIMEOUT_MS = 15_000;
const BASELINE_PROVIDER_UPGRADE_RETRY_MS = 60_000;
const MAX_BASELINE_MAINTENANCE_ATTEMPTS_PER_SCAN = 4;
const TARGET_ABORT_TIMEOUT_MS = 10_000;

type Timer = ReturnType<typeof setInterval>;

/**
 * How old a provider-readiness or capacity answer may be. A start is admitted
 * only on a "fresh" one (younger than its 30s cache). A tick with no start due
 * and a broadcast reuse the answer held, whatever its age ("cached"), and ask
 * only when none is held: both checks load the auth-profile store, so asking
 * every 30s with nothing to start was a block of SQLite reads on the loop
 * twice a minute (#13).
 */
type AdmissionFreshness = "fresh" | "cached";

/** A provider-readiness or capacity check in flight, for the admission revision it was asked under. */
type ReadinessFlight = { revision: number; decision: Promise<EngramProviderReadinessDecision> };
type CapacityFlight = {
  revision: number;
  reservePercent: number;
  decision: Promise<EngramCapacityDecision>;
};

// Monotonic, so a wall-clock step neither cuts a scan slice short nor stretches it.
const monotonicNow = (): number => performance.now();

/**
 * Runs the coordinator's own work outside its caller's gateway request scope and turn-use scope. A nested turn keeps
 * the outer turn's pool and its stricter flags, so a sleep launched inside a chat's turn would take the chat's pool for
 * its side calls; launched outside, it enters its own turn alone.
 */
function withoutCallerScopes<T>(run: () => T): T {
  return withoutPluginRuntimeGatewayRequestScope(() => withoutTurnUseScope(run));
}

/** One turn of the event loop: timers and I/O callbacks waiting behind the scan run first. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function parseEngramHeldBackNotes(value: unknown, heldAt: string): EngramHeldBackNote[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const byPath = new Map<string, EngramHeldBackNote>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const rawPath =
      typeof record.path === "string" ? record.path.trim().replaceAll("\\", "/").replace(/^\.\//, "") : "";
    const reason = typeof record.reason === "string" ? record.reason.trim().slice(0, 1_000) : "";
    if (!rawPath || !reason || rawPath.includes("\0")) {
      continue;
    }
    const segments = rawPath.split("/");
    if (
      segments.length !== 2 ||
      segments[0] !== ENGRAM_HELD_BACK_DIR ||
      !segments[1] ||
      segments[1] === "." ||
      segments[1] === ".." ||
      /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(segments[1])
    ) {
      continue;
    }
    byPath.set(rawPath, {
      name: segments[1],
      path: rawPath,
      reason,
      heldAt,
    });
  }
  return [...byPath.values()];
}

type ScanWaiter = { resolve: () => void; reject: (error: unknown) => void };

type EngramCompletionOutcome = {
  status: "completed" | "partial" | "faulted";
  pendingAfter: number | null;
  pendingSnapshotAfter: string[] | null;
  summary?: Record<string, unknown>;
  cleanupCompleted?: boolean;
  heldBackNotes?: EngramHeldBackNote[];
  message: string;
  failure?: EngramFailureClassification;
};

type EngramCompletionIntent = {
  agentRunId: string;
  completionToolCallId: string | null;
  outcome: EngramCompletionOutcome | null;
  persisted: boolean;
  settlement: Promise<void> | null;
};

type EngramFailureEpisodeResult = {
  applied: boolean;
  settings: EngramCoordinatorSettings;
};

type EngramOperationGate = {
  phase: "open" | "completing" | "revoked";
  activeLeaseIds: Set<string>;
  drainWaiters: Set<(state: "drained" | "revoked") => void>;
};

type EngramOperationLeaseState = {
  queueId: string;
  target: EngramOperationLease["target"];
};

export type EngramCoordinatorDependencies = {
  db?: DatabaseSync;
  now?: () => number;
  getRuntimeAdapter?: () => EngramRuntimeAdapter;
  getCapacityDecision?: (reservePercent: number) => Promise<EngramCapacityDecision>;
  getProviderReadinessDecision?: () => Promise<EngramProviderReadinessDecision>;
  /** Resolves Engram's effective context window (min across primary + fallbacks) for batch admission. */
  getContextWindowTokens?: () => number;
  /** Test seam. Production always uses the five-minute default. */
  startupGraceMs?: number;
  getGovernorStatus?: () => GovernorStatus;
  isDiskSafeguardActive?: () => boolean;
  broadcast?: GatewayBroadcastFn;
  abortAllEngramSessions?: (reason: string, sessionKeys?: ReadonlySet<string>) => void | Promise<void>;
  notifyOperator?: (notice: EngramOperatorFaultNotice) => void | Promise<void>;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
};

function asError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parsedTime(value: string | null): number | null {
  if (!value) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function circuitFromSettings(settings: EngramCoordinatorSettings) {
  return {
    cooldownUntil: settings.cooldownUntil,
    consecutiveFailures: settings.consecutiveFailures,
    lastFailureAt: settings.lastFailureAt,
    lastFailureReason: settings.lastFailureReason,
    circuitDisabledAt: settings.circuitDisabledAt,
    circuitDisabledReason: settings.circuitDisabledReason,
    probationAfterAt: settings.probationAfterAt,
  };
}

function unavailablePause(reason: string): EngramDispatchPause {
  return { paused: true, code: "runtime_unavailable", reason };
}

export class EngramCoordinator {
  readonly ownerId = `engram-coordinator:${randomUUID()}`;

  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly runtimeAdapter: () => EngramRuntimeAdapter;
  private readonly capacityDecision: (reservePercent: number) => Promise<EngramCapacityDecision>;
  private readonly providerReadinessDecision: () => Promise<EngramProviderReadinessDecision>;
  private readonly contextWindowTokens: () => number;
  private readonly startupGraceMs: number;
  private readonly governorStatus: () => GovernorStatus;
  private readonly diskSafeguardActive: () => boolean;
  private readonly broadcast?: GatewayBroadcastFn;
  private readonly abortAllEngramSessions: (reason: string, sessionKeys?: ReadonlySet<string>) => void | Promise<void>;
  private readonly notifyOperator: (notice: EngramOperatorFaultNotice) => void | Promise<void>;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;

  private tickTimer: Timer | null = null;
  private healthTimer: Timer | null = null;
  private tickInFlight: Promise<void> | null = null;
  private healthTickInFlight: Promise<void> | null = null;
  /** Takes the scan's job off the maintenance scheduler; null while it is not on it. */
  private unregisterScanJob: (() => void) | null = null;
  /** A Memory Space scan asked for and not started yet; the next tick runs it. */
  private scanRequested = false;
  /** Callers waiting for the scan the next tick runs. */
  private scanWaiters: ScanWaiter[] = [];
  private unregisterCoreBridge: (() => void) | null = null;
  private started = false;
  private startedAt: number | null = null;
  private stopping = false;
  private ticking = false;
  private kickPending = false;
  private healthTicking = false;
  private healthKickPending = false;
  private failureEpisode: Promise<EngramFailureEpisodeResult> | null = null;
  private healthFailClosedReason: string | null = null;
  private inventoryScanFailureReason: string | null = null;
  /** Failed inventory scans in a row, which set the wait before the next. */
  private inventoryScanFailures = 0;
  /** When the current run of failures began, and whether the last listing that ended it only ran out of time. */
  private inventoryScanFailingSince: number | null = null;
  private inventoryScanTimedOut = false;
  /** The scheduled scan that makes the next try, and whether a try is under way: what the status shows. */
  private inventoryNextTryAt: number | null = null;
  private inventoryTryRunning = false;
  /** When the scan job was registered or last ran, and its interval: the next scheduled scans are counted from it. */
  private scanCadence: { from: number; intervalMs: number } | null = null;
  /** Whether the operator has been told about the current run of failures, and when they last were about any. */
  private inventoryScanFailureTold = false;
  private inventoryScanToldAt: number | null = null;
  /**
   * True while a listing of the Memory Spaces runs, past the scan's deadline
   * too: the deadline ends the wait, not the listing.
   */
  private inventoryListingRunning = false;
  private controlGeneration = 0;
  private controlCancellationReason: string | null = null;
  private readonly runWatchers = new Map<string, Promise<void>>();
  /** Active runs whose admitted pending set was bounded to a batch; used to re-queue any tail after settlement. */
  private readonly batchTruncatedRuns = new Set<string>();
  /** Active runs that already got one extra chance after reporting completion with zero inbox progress. */
  private readonly zeroProgressRetriedRuns = new Set<string>();
  // Deliberately process-local. A restart before command settlement leaves the
  // durable run active, so normal lease recovery faults it instead of trusting
  // a completion whose tool result may never have reached the transcript.
  private readonly completionIntents = new Map<string, EngramCompletionIntent>();
  private readonly operationGates = new Map<string, EngramOperationGate>();
  private readonly operationLeases = new Map<string, EngramOperationLeaseState>();
  private lastScanAt: number | null = null;
  private nextScanAt: number | null = null;
  private readonly pendingScanDeferrals = new PendingScanDeferrals(log);
  private cachedCapacity: { at: number; value: EngramCapacityDecision } | null = null;
  private cachedProviderReadiness: {
    at: number;
    value: EngramProviderReadinessDecision;
  } | null = null;
  // Route and provider changes can arrive while an admission check is in flight.
  // Only a result from the current revision may repopulate either cache.
  private modelAdmissionRevision = 0;
  private lastPause: EngramDispatchPause = unavailablePause("Engram coordinator is starting.");
  private updateBroadcastPending = false;
  private lastBroadcastFingerprint: string | null = null;
  /**
   * The 5s ticks build the status snapshot only when what it is built from has
   * moved (#13): this counter, bumped by every explicit update for a change
   * the store cannot see, the store's revision (`state-revision.ts`), the
   * dispatch pause, the scan times and the in-memory faults. Every tick used to
   * build the whole snapshot and its JSON fingerprint just to compare them.
   */
  private updateRevision = 0;
  private lastSnapshotKey: string | null = null;
  /** An update asked for while one was being built; it is built when that one settles. */
  private updateRequested = false;
  private readinessInFlight: ReadinessFlight | null = null;
  private capacityInFlight: CapacityFlight | null = null;

  constructor(deps: EngramCoordinatorDependencies = {}) {
    this.db = deps.db ?? getPlayerOneDb();
    this.now = deps.now ?? Date.now;
    this.runtimeAdapter =
      deps.getRuntimeAdapter ??
      (() => {
        throw new Error("engram_gateway_runtime_not_configured");
      });
    this.capacityDecision = deps.getCapacityDecision ?? getEngramCapacityDecision;
    this.providerReadinessDecision = deps.getProviderReadinessDecision ?? getEngramProviderReadinessDecision;
    this.contextWindowTokens =
      /* secret-scan-ok -- context window token count */ deps.getContextWindowTokens ??
      getEngramRouteContextWindowTokens;
    this.startupGraceMs = Math.max(0, deps.startupGraceMs ?? STARTUP_GRACE_MS);
    this.governorStatus = deps.getGovernorStatus ?? getResourceGovernorStatus;
    this.diskSafeguardActive = deps.isDiskSafeguardActive ?? (() => getDiskSafeguardStatus().active);
    this.broadcast = deps.broadcast;
    this.abortAllEngramSessions = deps.abortAllEngramSessions ?? (() => {});
    this.notifyOperator = deps.notifyOperator ?? (() => {});
    this.setIntervalFn = deps.setInterval ?? setInterval;
    this.clearIntervalFn = deps.clearInterval ?? clearInterval;
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.stopping = false;
    this.startedAt = this.now();
    try {
      installEngramStateRevision(this.db);
    } catch (error) {
      // Without it every tick builds the snapshot to compare, as before.
      log.warn(`Engram state revision unavailable: ${asError(error)}`);
    }
    this.unregisterCoreBridge = registerEngramCoreBridge(this.buildCoreBridge());
    this.started = true;

    const recovery = recoverEngramLeases(this.ownerId, this.now(), this.db);
    if (recovery.failureEvents.length > 0) {
      const first = recovery.failureEvents[0];
      const reason =
        recovery.failureEvents.length === 1
          ? first.reason
          : `${recovery.failureEvents.length} Engram runs were interrupted by gateway recovery.`;
      await Promise.resolve()
        .then(() => this.abortSessionsBounded(reason, undefined, "Engram recovery session abort"))
        .catch((error) => {
          log.warn(`failed to abort recovered Engram sessions: ${asError(error)}`);
        });
      await this.notifyFault(first.slug, reason, getEngramCoordinatorSettings(this.db));
    }

    // Through the periodic seam, so a block while either tick is open names it.
    // Detach interval creation from any caller's scopes.
    this.tickTimer = withoutCallerScopes(() =>
      this.setIntervalFn(() => runPeriodicTask(COORDINATOR_TICK_TASK, () => this.startTick()), COORDINATOR_TICK_MS),
    );
    this.tickTimer.unref?.();
    this.healthTimer = withoutCallerScopes(() =>
      this.setIntervalFn(() => runPeriodicTask(HEALTH_TICK_TASK, () => this.startHealthTick()), COORDINATOR_TICK_MS),
    );
    this.healthTimer.unref?.();
    // The first scan runs now, as it always has, and the scan's job takes the
    // cadence from there.
    this.scanSoon();
    this.kick();
    this.kickHealth();
  }

  async stop(): Promise<void> {
    if (!this.started) {
      return;
    }
    this.stopping = true;
    this.started = false;
    this.startedAt = null;
    const shutdownReason = "Gateway stopped before Engram produced a verified completion.";
    this.invalidateActiveLaunches(shutdownReason);
    if (this.tickTimer) {
      this.clearIntervalFn(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.healthTimer) {
      this.clearIntervalFn(this.healthTimer);
      this.healthTimer = null;
    }
    this.unregisterScanJob?.();
    this.unregisterScanJob = null;
    // No tick will start for a scan still waiting, so its callers are let go
    // here; the scheduler's run must not stay in flight for the next coordinator.
    this.scanRequested = false;
    for (const waiter of this.scanWaiters.splice(0)) {
      waiter.resolve();
    }
    const active = this.activeQueueItems();
    if (active.length > 0) {
      // Graceful shutdown (T-1211): abort active sessions and cleanly re-queue
      // active runs at the head of the queue without tripping failSuspicious or
      // opening a 24 h cooldown. The 5-minute startup grace still guards
      // restarts, and the crash path (`recoverEngramLeases`) stays unchanged.
      try {
        await this.abortSessionsBounded(shutdownReason, undefined, "Engram shutdown session abort");
      } catch (abortError) {
        log.warn(`failed to abort Engram sessions during shutdown: ${asError(abortError)}`);
      }
      try {
        requeueActiveEngramsForShutdown(shutdownReason, this.now(), this.db);
      } catch (error) {
        log.warn(`failed to re-queue active Engrams during shutdown: ${asError(error)}`);
        for (const item of this.activeQueueItems()) {
          try {
            cancelActiveEngram(item.id, shutdownReason, this.db);
          } catch (settleError) {
            log.warn(`failed to settle Engram ${item.id} during shutdown: ${asError(settleError)}`);
          }
        }
      }
    }
    this.unregisterCoreBridge?.();
    this.unregisterCoreBridge = null;
  }

  kick(): void {
    void this.startTick();
  }

  /**
   * Starts a tick, or marks one to follow the tick in flight, and returns the
   * tick in flight, for the periodic seam to count as open. Never rejects.
   */
  private startTick(): Promise<void> | undefined {
    if (!this.started) {
      return undefined;
    }
    if (this.ticking) {
      this.kickPending = true;
      return this.tickInFlight ?? undefined;
    }
    this.ticking = true;
    // Detach coordinator kicks from the scopes of whatever kicked: a kick
    // triggered during a node or client RPC, or inside a chat's turn, must never
    // carry that caller's role, pool or turn into Engram's own `agent` launch or
    // continuation.
    const tick = withoutCallerScopes(() =>
      this.tick()
        .catch((error) => log.warn(`coordinator tick failed: ${asError(error)}`))
        .finally(() => {
          this.ticking = false;
          this.tickInFlight = null;
          if (this.kickPending) {
            this.kickPending = false;
            queueMicrotask(() => this.kick());
          }
        }),
    );
    this.tickInFlight = tick;
    return tick;
  }

  /**
   * Puts the Memory Space scan on the gateway's maintenance scheduler (#13) at
   * the configured interval, its first run one interval from now, replacing
   * the registration it had. A refused registration leaves the scans that are
   * asked for (start, settings changes) and is logged: the coordinator keeps
   * dispatching either way.
   */
  private registerScanJob(): void {
    this.unregisterScanJob?.();
    this.unregisterScanJob = null;
    const intervalMs = getEngramCoordinatorSettings(this.db).scanIntervalSeconds * 1_000;
    this.scanCadence = null;
    try {
      this.unregisterScanJob = registerMaintenanceJob({
        name: MEMORY_SPACE_SCAN_JOB,
        label: "Memory Space scan",
        description:
          "Checks each Memory Space for new inbox notes and files to organise, and queues a sleep run when one is due.",
        intervalMs,
        run: (context) => this.runScheduledScan(context),
        // The tick that ran the scan has logged its failure already.
        onError: () => {},
      });
      this.scanCadence = { from: this.now(), intervalMs };
    } catch (error) {
      log.warn(`Memory Space scan not scheduled: ${asError(error)}`);
    }
  }

  /**
   * A scan on the next tick, which the caller kicks, and the scan's cadence
   * restarted from it, so the next scheduled scan is one interval after this
   * one, which is what `nextScanAt` reports. For the first scan at start and
   * for a change an operator makes.
   */
  private scanSoon(): void {
    if (!this.started) {
      return;
    }
    this.registerScanJob();
    void runPeriodicTask(
      MEMORY_SPACE_SCAN_JOB,
      () => this.requestScan(),
      () => {},
    );
  }

  private async runScheduledScan(context: MaintenanceRunContext): Promise<void> {
    if (!this.started) {
      return;
    }
    if (this.scanCadence) {
      this.scanCadence.from = this.now();
    }
    // A failed inventory scan holds the next one off (nextScanAt), unless the
    // operator asks for it with Run now.
    if (
      !context.requested &&
      this.inventoryScanFailureReason !== null &&
      this.nextScanAt !== null &&
      this.now() < this.nextScanAt
    ) {
      // Counted again from this run: a pause of the job moves its later runs.
      this.inventoryNextTryAt = this.scheduledScanAtOrAfter(this.nextScanAt, this.now());
      return;
    }
    const scanned = this.requestScan();
    this.kick();
    await scanned;
  }

  /**
   * Asks the next tick for a Memory Space scan, so a scan never runs beside a
   * dispatch, and settles when a scan started after this call has finished:
   * rejected with its failure, or resolved when the coordinator stops first.
   * The caller kicks.
   */
  private requestScan(): Promise<void> {
    if (!this.started) {
      return Promise.resolve();
    }
    const done = new Promise<void>((resolve, reject) => {
      this.scanWaiters.push({ resolve, reject });
    });
    this.scanRequested = true;
    return done;
  }

  private invalidateModelAdmission(options: { refreshUsage?: boolean } = {}): void {
    this.modelAdmissionRevision += 1;
    this.cachedProviderReadiness = null;
    this.cachedCapacity = null;
    if (options.refreshUsage) {
      invalidateProviderUsageSummaryCache();
    }
  }

  recheckModelAdmission(options: { refreshUsage?: boolean } = {}): void {
    this.invalidateModelAdmission(options);
    this.emitUpdate();
    this.kick();
  }

  private async tick(): Promise<void> {
    if (!this.started) {
      return;
    }
    if (this.scanRequested) {
      this.scanRequested = false;
      const waiters = this.scanWaiters.splice(0);
      try {
        await this.scanAndQueue(this.now());
      } catch (error) {
        for (const waiter of waiters) {
          waiter.reject(error);
        }
        throw error;
      }
      for (const waiter of waiters) {
        waiter.resolve();
      }
    }
    await this.dispatchAvailable();
    this.emitUpdateIfChanged();
  }

  private kickHealth(): void {
    void this.startHealthTick();
  }

  /** As `startTick`, for the health supervisor. Never rejects. */
  private startHealthTick(): Promise<void> | undefined {
    if (!this.started || this.healthFailClosedReason) {
      return undefined;
    }
    if (this.healthTicking) {
      this.healthKickPending = true;
      return this.healthTickInFlight ?? undefined;
    }
    this.healthTicking = true;
    const tick = withoutCallerScopes(() =>
      this.healthTick()
        .catch((error) => this.failClosedCoordinator(error, "Engram health supervisor failed and was stopped"))
        .catch((error) => log.warn(`coordinator health fail-safe failed: ${asError(error)}`))
        .finally(() => {
          this.healthTicking = false;
          this.healthTickInFlight = null;
          if (this.healthKickPending) {
            this.healthKickPending = false;
            queueMicrotask(() => this.kickHealth());
          }
        }),
    );
    this.healthTickInFlight = tick;
    return tick;
  }

  private async healthTick(): Promise<void> {
    if (!this.started || this.healthFailClosedReason) {
      return;
    }
    if (this.failureEpisode) {
      await this.failureEpisode;
      return;
    }
    const now = this.now();
    const recovery = recoverExpiredEngramLeases(now, this.db, this.ownerId);
    if (recovery.failureEvents.length > 0) {
      const first = recovery.failureEvents[0];
      const reason =
        recovery.failureEvents.length === 1
          ? first.reason
          : `${recovery.failureEvents.length} Engram runs missed their lease or health-check deadline.`;
      await this.failRecoveredLaunch(
        first.slug,
        reason,
        recovery.failureEvents.length === 1 ? first.failure : undefined,
      );
      return;
    }
    if (recovery.requeuedQueueIds.length > 0) {
      this.invalidateActiveLaunches("Engram launch lease expired before the session was prepared.");
    }
    await this.superviseHealth(now);
    this.emitUpdateIfChanged();
  }

  /**
   * One pass over every registered Memory Space: sync the inventory, keep each
   * Space's baseline, and queue a sleep run for each one with work due.
   *
   * Each Space's inspection once read its contracts, inbox and zones
   * synchronously, and the awaits between them settled as microtasks, so the
   * whole pass was one macrotask: 180-450ms over 15 Spaces on a loaded 8-core
   * NAS, once a minute. The pending-work check now reads through fs/promises;
   * what stays synchronous around it is bounded by yielding a turn between two
   * Spaces once a stretch has held the loop for MEMORY_SPACE_SCAN_SLICE_MS.
   */
  private async scanAndQueue(now: number): Promise<void> {
    let sliceStartedAt = monotonicNow();
    const settings = getEngramCoordinatorSettings(this.db);
    this.lastScanAt = now;
    this.nextScanAt = now + settings.scanIntervalSeconds * 1_000;
    let adapter: EngramRuntimeAdapter;
    try {
      adapter = this.runtimeAdapter();
    } catch (error) {
      this.lastPause = unavailablePause(`Engram runtime is unavailable: ${asError(error)}`);
      return;
    }

    if (this.inventoryListingRunning) {
      // The listing the last scan gave up on is still reading. Another beside
      // it would only add to what is slowing it down.
      const reason = this.inventoryScanFailureReason ?? "Engram Memory Space inventory scan is still running.";
      // How that listing failed still stands: nothing new is known.
      await this.holdAfterFailedInventoryScan(reason, "the listing from an earlier scan is still running");
      return;
    }
    let spaces: EngramLegacyMemorySpace[];
    this.inventoryTryRunning = true;
    if (this.inventoryScanFailureReason !== null) {
      // The status says a try is under way, rather than when it was due.
      this.emitUpdate();
    }
    try {
      // This bounds asynchronous adapter settlement. JavaScript cannot
      // pre-empt a synchronous filesystem call that blocks the event loop.
      spaces = await withTimeout(() => this.listInventory(adapter), {
        timeoutMs: INVENTORY_SCAN_TIMEOUT_MS,
        label: "Engram Memory Space inventory scan",
      });
    } catch (error) {
      const reason = `Engram Memory Space inventory scan failed: ${asError(error)}`;
      this.inventoryScanTimedOut = TimeoutError.is(error);
      this.inventoryTryRunning = false;
      await this.holdAfterFailedInventoryScan(reason, reason);
      return;
    } finally {
      this.inventoryTryRunning = false;
    }
    if (this.inventoryScanFailures > 0) {
      log.info(`evt=${INVENTORY_SCAN_RECOVERED_EVENT} failedScans=${this.inventoryScanFailures}`);
    }
    this.inventoryScanFailureReason = null;
    this.inventoryScanFailures = 0;
    this.inventoryScanFailingSince = null;
    this.inventoryNextTryAt = null;
    this.inventoryScanFailureTold = false;
    importLegacyEngramSettings(spaces, this.db);
    syncEngramMemoryInventory(spaces, this.db);
    if (await this.failRemovedActiveMemorySpace(spaces)) {
      return;
    }
    if (await this.failChangedActiveTarget(adapter)) {
      return;
    }
    const registered = new Set(spaces.map((space) => space.slug.trim()).filter(Boolean));
    const spacesBySlug = new Map(spaces.map((space) => [space.slug.trim(), space]));
    const activeSlugs = new Set(this.activeQueueItems().map((item) => item.slug));
    let baselineMaintenanceAttempts = 0;
    for (const memory of listEngramMemorySettings(this.db)) {
      if (monotonicNow() - sliceStartedAt >= MEMORY_SPACE_SCAN_SLICE_MS) {
        await yieldToEventLoop();
        sliceStartedAt = monotonicNow();
        if (!this.started) {
          return;
        }
      }
      if (!registered.has(memory.slug)) {
        continue;
      }
      if (activeSlugs.has(memory.slug)) {
        continue;
      }
      if (memory.heldBackNotes.length > 0 && adapter.existingHeldBackPaths) {
        await this.pruneHeldBackNotes(adapter, memory);
      }
      const space = spacesBySlug.get(memory.slug);
      const baselineDue =
        !(memory.faultAt && !memory.sleepEnabled) &&
        isEngramBaselineMaintenanceDue({
          memory,
          space,
          desiredVersion: MEMORY_SPACE_BASELINE_VERSION,
          now,
        });
      if (baselineDue && baselineMaintenanceAttempts >= MAX_BASELINE_MAINTENANCE_ATTEMPTS_PER_SCAN) {
        continue;
      }
      if (baselineDue) {
        baselineMaintenanceAttempts += 1;
      }
      const baseline = await this.maintainMemoryBaseline({
        memory,
        space,
        adapter,
        now,
      });
      if (baseline === "halted") {
        return;
      }
      if (baseline === "deferred") {
        continue;
      }
      const maintainedMemory = getEngramMemorySettings(memory.slug, this.db);
      if (!maintainedMemory?.sleepEnabled) {
        continue;
      }
      try {
        // A check past its deadline defers this Space to the next scan and
        // goes on to the next Space; it is never a fault (pending-scan.ts).
        const inspected = await inspectPendingWithinDeadline(adapter, memory.slug);
        if (!inspected.ok) {
          const deferral = this.pendingScanDeferrals.defer(memory.slug, inspected.timedOutAfterMs, now);
          if (deferral.tellOperator) {
            await this.notifyPendingScanDeferred(memory.slug, deferral.scans, inspected.timedOutAfterMs);
          }
          continue;
        }
        this.pendingScanDeferrals.completed(memory.slug);
        const currentMemory = getEngramMemorySettings(memory.slug, this.db);
        if (!currentMemory?.sleepEnabled) {
          continue;
        }
        const pending = withRequiredInitialCleanup(currentMemory, inspected.pending);
        const candidate = evaluateAutomaticEngramCandidate({
          memory: currentMemory,
          pending,
          now,
          minStartIntervalMinutes: settings.minStartIntervalMinutes,
        });
        if (candidate) {
          enqueueEngram(
            {
              slug: candidate.slug,
              triggerKind: "automatic",
              reason: candidate.reason,
              priority: candidate.priority,
              notBeforeAt: candidate.notBeforeAt,
            },
            this.db,
          );
        }
      } catch (error) {
        const isolated = await this.handlePreflightFailure({
          slug: memory.slug,
          error,
          context: "Engram pending-work scan failed",
        });
        if (!isolated) {
          return;
        }
      }
    }
  }

  /** The adapter's listing, marked as running until it settles, whoever has stopped waiting for it. */
  private async listInventory(adapter: EngramRuntimeAdapter): Promise<EngramLegacyMemorySpace[]> {
    this.inventoryListingRunning = true;
    try {
      return await adapter.listMemorySpaces();
    } finally {
      this.inventoryListingRunning = false;
    }
  }

  /**
   * Pauses dispatch on a failed inventory scan and holds the next one off,
   * longer after each failure in a row. The operator is told once per run of
   * failures and at most once an hour, so a scan that fails and recovers in
   * turn does not send a stream of notices.
   */
  private async holdAfterFailedInventoryScan(reason: string, logLine: string): Promise<void> {
    const now = this.now();
    this.inventoryScanFailures += 1;
    const retryAt = now + computeBackoff(INVENTORY_SCAN_RETRY_POLICY, this.inventoryScanFailures);
    this.nextScanAt = Math.max(this.nextScanAt ?? retryAt, retryAt);
    this.inventoryScanFailureReason = reason;
    this.inventoryScanFailingSince ??= now;
    this.inventoryNextTryAt = this.scheduledScanAtOrAfter(this.nextScanAt, now);
    this.lastPause = this.failedInventoryPause(reason);
    log.warn(`${logLine}; failedScans=${this.inventoryScanFailures}`);
    const noticeDue =
      this.inventoryScanToldAt === null || now - this.inventoryScanToldAt >= INVENTORY_SCAN_NOTICE_INTERVAL_MS;
    if (!this.inventoryScanFailureTold && noticeDue) {
      this.inventoryScanFailureTold = true;
      this.inventoryScanToldAt = now;
      const notice: EngramOperatorFaultNotice = { kind: "coordinator_fault", reason, retryAt: this.nextScanAt };
      try {
        await withTimeout(() => Promise.resolve(this.notifyOperator(notice)), {
          timeoutMs: 10_000,
          label: "Engram coordinator fault notification",
        });
      } catch (notifyError) {
        log.warn(`Engram coordinator fault notification failed: ${asError(notifyError)}`);
      }
    }
    this.emitUpdate();
  }

  /**
   * When the first scheduled scan at or after `holdUntil` runs, or null when no
   * scan is scheduled. The scan job keeps its own cadence, so the retry waits
   * for it, up to one interval past the hold. A run longer than the interval
   * moves the next one to an interval after its end, as the scheduler does.
   */
  private scheduledScanAtOrAfter(holdUntil: number, now: number): number | null {
    if (!this.scanCadence) {
      return null;
    }
    const { from, intervalMs } = this.scanCadence;
    const base = now - from > intervalMs ? now : from;
    return base + Math.max(1, Math.ceil((holdUntil - base) / intervalMs)) * intervalMs;
  }

  /** The pause while the last Memory Space check failed, worked out when it is read, since the hour passes by itself. */
  private failedInventoryPause(reason: string): EngramDispatchPause {
    const failingFor = this.now() - (this.inventoryScanFailingSince ?? this.now());
    const slow = this.inventoryScanTimedOut && failingFor < INVENTORY_SCAN_SLOW_LIMIT_MS;
    return {
      ...unavailablePause(reason),
      check: {
        state: slow ? "slow" : "failing",
        // None while the operator has the scan paused on Background Tasks.
        nextTryAt: isMaintenanceJobPaused(MEMORY_SPACE_SCAN_JOB) ? null : this.inventoryNextTryAt,
        running: this.inventoryTryRunning,
      },
    };
  }

  private async disableMemoryAfterPreflightFailure(
    slug: string,
    failure: EngramFailureClassification & {
      scope: "memory_space";
      permanence: "permanent";
    },
    expectedQueueId?: string,
  ): Promise<boolean> {
    const faultAt = this.now();
    const items = listEngramQueueForSlugs([slug], this.db);
    for (const item of items) {
      this.clearRunGuards(item.id);
    }
    const sessionKeys = new Set(
      items.flatMap((item) => (item.status !== "queued" && item.sessionKey ? [item.sessionKey] : [])),
    );
    const disabled = disableEngramMemoryAfterScanFailure({ slug, failure, expectedQueueId, now: faultAt }, this.db);
    if (!disabled) {
      return false;
    }
    if (sessionKeys.size > 0) {
      await this.abortSessionsBounded(failure.reason, sessionKeys, "Engram target-local session abort");
    }
    try {
      await withTimeout(
        () =>
          Promise.resolve(
            this.notifyOperator({
              kind: "memory_fault",
              slug,
              reason: failure.reason,
              faultAt,
              scope: failure.scope,
              permanence: failure.permanence,
              category: failure.category,
              code: failure.code,
              remediation: failure.remediation,
            }),
          ),
        { timeoutMs: 10_000, label: "Engram Memory Space fault notification" },
      );
    } catch (error) {
      log.warn(`Engram Memory Space fault notification failed: ${asError(error)}`);
    }
    this.emitUpdate();
    return true;
  }

  private async handlePreflightFailure(input: {
    slug: string;
    error: unknown;
    context: string;
    trigger?: EngramQueueItem;
  }): Promise<boolean> {
    if (input.trigger && !this.activeQueueItems().some((item) => item.id === input.trigger?.id)) {
      return true;
    }
    const failure = parseEngramFailureFromError(input.error);
    const reason = failure?.reason ?? `${input.context}: ${asError(input.error)}`;
    if (isPermanentMemorySpaceFailure(failure)) {
      try {
        const applied = await this.disableMemoryAfterPreflightFailure(input.slug, failure, input.trigger?.id);
        if (!applied) {
          return true;
        }
        this.kick();
        return true;
      } catch (error) {
        const isolationReason = `Engram could not safely isolate a permanent Memory Space preflight fault: ${asError(error)}`;
        await this.failUnscoped(input.slug, isolationReason, failure);
        return false;
      }
    }
    // Confined to this Space but retryable, such as a file the gateway may not
    // read (#13): park this Space alone, as a run's own fault would be.
    if (isParkableMemorySpaceFailure(failure)) {
      return await this.parkMemorySpace({ slug: input.slug, trigger: input.trigger }, reason, failure);
    }
    if (input.trigger) {
      await this.failSuspicious(input.trigger, reason, "failed", failure ?? undefined);
    } else {
      await this.failUnscoped(input.slug, reason, failure ?? undefined);
    }
    return false;
  }

  private async maintainMemoryBaseline(input: {
    memory: EngramMemorySettings;
    space?: EngramLegacyMemorySpace;
    adapter: EngramRuntimeAdapter;
    now: number;
    force?: boolean;
    trigger?: EngramQueueItem;
  }): Promise<"ready" | "deferred" | "halted"> {
    if (input.memory.faultAt && !input.memory.sleepEnabled) {
      return "deferred";
    }
    const due =
      input.force ||
      isEngramBaselineMaintenanceDue({
        memory: input.memory,
        space: input.space,
        desiredVersion: MEMORY_SPACE_BASELINE_VERSION,
        now: input.now,
      });
    if (!due) {
      // "unsupported" has to defer alongside "deferred" and "failed". Recording
      // an unsupported result still advances baseline_checked_version, so the
      // due check goes quiet for the rest of the recheck window; without this
      // the Space reports ready, gets scanned and queued, and launchClaim's
      // forced check cancels the work again -- churn plus a cancelled run row
      // every cycle while a provider rolls forward.
      return input.memory.baselineStatus === "deferred" ||
        input.memory.baselineStatus === "failed" ||
        input.memory.baselineStatus === "unsupported"
        ? "deferred"
        : "ready";
    }

    const inventoryIdentity = input.space
      ? {
          id: input.space.memoryId ?? null,
          bindingVersion: input.space.bindingVersion ?? null,
        }
      : undefined;
    const expectedIdentity =
      input.space?.memoryId && typeof input.space.bindingVersion === "number"
        ? {
            id: input.space.memoryId,
            bindingVersion: input.space.bindingVersion,
          }
        : input.memory.baselineMemoryId !== null && input.memory.baselineBindingVersion !== null
          ? {
              id: input.memory.baselineMemoryId,
              bindingVersion: input.memory.baselineBindingVersion,
              ...(input.memory.baselineRootFingerprint
                ? { rootFingerprint: input.memory.baselineRootFingerprint }
                : {}),
            }
          : undefined;
    if (!input.adapter.maintainBaseline) {
      recordEngramBaselineMaintenance(
        {
          slug: input.memory.slug,
          checkedVersion: MEMORY_SPACE_BASELINE_VERSION,
          status: "unsupported",
          identity: inventoryIdentity,
          code: "memory_baseline_provider_unsupported",
          reason: "The active Memory Space provider does not yet support baseline maintenance.",
          now: input.now,
          recheckAfterMs: BASELINE_PROVIDER_UPGRADE_RETRY_MS,
        },
        this.db,
      );
      return "deferred";
    }

    try {
      const result = await withTimeout(
        () => Promise.resolve(input.adapter.maintainBaseline!(input.memory.slug, expectedIdentity)),
        {
          timeoutMs: BASELINE_MAINTENANCE_TIMEOUT_MS,
          label: `Memory Space baseline maintenance for ${input.memory.slug}`,
        },
      );
      if (!result) {
        recordEngramBaselineMaintenance(
          {
            slug: input.memory.slug,
            checkedVersion: MEMORY_SPACE_BASELINE_VERSION,
            status: "unsupported",
            identity: inventoryIdentity,
            code: "memory_baseline_provider_unsupported",
            reason: "The active Memory Space provider does not yet support baseline maintenance.",
            now: input.now,
            recheckAfterMs: BASELINE_PROVIDER_UPGRADE_RETRY_MS,
          },
          this.db,
        );
        return "deferred";
      }
      if (result.version !== MEMORY_SPACE_BASELINE_VERSION) {
        recordEngramBaselineMaintenance(
          {
            slug: input.memory.slug,
            checkedVersion: MEMORY_SPACE_BASELINE_VERSION,
            status: "deferred",
            identity: result.identity,
            code: "memory_baseline_version_incompatible",
            reason: "The Memory Space provider and gateway do not agree on the baseline maintenance version.",
            now: input.now,
            recheckAfterMs: BASELINE_PROVIDER_UPGRADE_RETRY_MS,
          },
          this.db,
        );
        return "deferred";
      }
      if (
        (input.space?.memoryId && result.identity.id !== input.space.memoryId) ||
        (typeof input.space?.bindingVersion === "number" &&
          result.identity.bindingVersion !== input.space.bindingVersion)
      ) {
        recordEngramBaselineMaintenance(
          {
            slug: input.memory.slug,
            checkedVersion: result.version,
            status: "deferred",
            identity: result.identity,
            code: "memory_baseline_target_changed",
            reason: "The Memory Space binding changed during baseline maintenance and will be checked again.",
            now: input.now,
            recheckAfterMs: 60_000,
          },
          this.db,
        );
        return "deferred";
      }
      recordEngramBaselineMaintenance(
        {
          slug: input.memory.slug,
          checkedVersion: result.version,
          status: result.status,
          identity: result.identity,
          code: result.code,
          reason: result.reason,
          now: input.now,
          ...(result.status === "deferred" ? { recheckAfterMs: 60 * 60_000 } : {}),
        },
        this.db,
      );
      if (result.status === "deferred") {
        log.warn(
          `Memory Space baseline maintenance deferred for ${input.memory.slug}: ${result.reason ?? result.code ?? "review required"}`,
        );
        return "deferred";
      }
      // Only a new finding awaits anything: the ordinary healthy check must
      // not add a tick to the scan it sits in.
      if (result.code && result.reason && result.code !== input.memory.baselineCode) {
        await this.notifyBaselineAdvisory(input.memory.slug, result.code, result.reason);
      }
      return "ready";
    } catch (error) {
      const failure = parseEngramFailureFromError(error);
      const reason = failure?.reason ?? `Memory Space baseline maintenance failed: ${asError(error)}`;
      recordEngramBaselineMaintenance(
        {
          slug: input.memory.slug,
          checkedVersion: MEMORY_SPACE_BASELINE_VERSION,
          status: "failed",
          identity: inventoryIdentity,
          code: failure?.code ?? "memory_baseline_maintenance_failed",
          reason,
          now: input.now,
        },
        this.db,
      );
      const isolated = await this.handlePreflightFailure({
        slug: input.memory.slug,
        error,
        context: "Memory Space baseline maintenance failed",
        trigger: input.trigger,
      });
      return isolated ? "deferred" : "halted";
    }
  }

  /**
   * A healthy or repaired baseline that still carries a code is an advisory:
   * something for the operator that does not stop the Space sleeping, such as
   * old inbox notes it could not admit (old tracker #900). Said once, when the
   * finding first appears; the stored code is what remembers it was said, so a
   * restart does not repeat it, and a check that finds nothing clears it.
   */
  private async notifyBaselineAdvisory(slug: string, code: string, reason: string): Promise<void> {
    try {
      await this.notifyOperator({ kind: "memory_advisory", slug, code, reason });
    } catch (error) {
      log.warn(`Engram Memory Space advisory notification failed: ${asError(error)}`);
    }
  }

  /**
   * A Space put off on every scan for a while: it shows as on but does not
   * sleep, and nothing else would say so (pending-scan.ts). Told once per run
   * of deferrals; a failed notice never stops the scan.
   */
  private async notifyPendingScanDeferred(slug: string, deferredScans: number, timeoutMs: number): Promise<void> {
    try {
      await this.notifyOperator({ kind: "memory_scan_deferred", slug, deferredScans, timeoutMs });
    } catch (error) {
      log.warn(`Engram pending-scan deferral notification failed: ${asError(error)}`);
    }
  }

  private async failRemovedActiveMemorySpace(spaces: readonly { slug: string }[]): Promise<boolean> {
    const registered = new Set(spaces.map((space) => space.slug.trim()).filter(Boolean));
    const missing = this.activeQueueItems().find((item) => !registered.has(item.slug));
    if (!missing) {
      return false;
    }
    const episode = await this.failSuspicious(
      missing,
      "The target Memory Space disappeared from the registry during its active Engram run.",
      "failed",
    );
    return episode.applied;
  }

  private async failChangedActiveTarget(adapter: EngramRuntimeAdapter): Promise<boolean> {
    for (const active of this.activeQueueItems()) {
      let current: EngramTargetBinding;
      try {
        current = await adapter.resolveTargetBinding(active.slug);
      } catch (error) {
        // Route through the shared preflight handler rather than stringifying
        // the error into a reason. A target whose root has permanently gone
        // raises a classified MemorySpacePermanentFaultError here exactly as it
        // does during the pending-work scan, and stringifying it dropped the
        // classification, so a per-space fault counted against the global
        // circuit (the escalation issue #342 fixed for the scan path).
        // Either outcome ends this scan: the queue changed underneath us, and
        // the next scan is a second away.
        await this.handlePreflightFailure({
          slug: active.slug,
          error,
          context: "Engram target binding could not be verified during supervision",
          trigger: active,
        });
        return true;
      }
      if (!sameTargetBinding(active.targetBinding, current)) {
        const episode = await this.failSuspicious(
          active,
          "Engram target binding changed during the active sleep run.",
          "failed",
        );
        return episode.applied;
      }
    }
    return false;
  }

  private async superviseHealth(now: number): Promise<void> {
    if (this.failureEpisode) {
      await this.failureEpisode;
      return;
    }

    let adapter: EngramRuntimeAdapter;
    try {
      adapter = this.runtimeAdapter();
    } catch (error) {
      const active = this.activeQueueItems()[0];
      if (active) {
        await this.failSuspicious(
          active,
          `Engram runtime disappeared during health supervision: ${asError(error)}`,
          "failed",
        );
      }
      return;
    }

    for (const missed of listEngramMissedHealthChecks(now, 100, this.db)) {
      if (this.failureEpisode) {
        return;
      }
      if (await this.settleMissedHealthCheck(adapter, missed, now)) {
        return;
      }
    }

    for (const due of listEngramHealthChecksDue(now, 100, this.db)) {
      if (this.failureEpisode) {
        return;
      }
      let marked: EngramQueueItem;
      try {
        marked = markEngramHealthCheckSent({ queueId: due.id, leaseOwner: this.ownerId, now }, this.db);
        await withTimeout(() => this.deliverHealthCheck(adapter, marked), {
          timeoutMs: HEALTH_CHECK_INJECTION_TIMEOUT_MS,
          label: "Engram health-check injection",
        });
      } catch (error) {
        const stillActive = due.sessionKey ? getActiveEngramBySession(due.sessionKey, this.db) : null;
        if (!stillActive || stillActive.id !== due.id) {
          continue;
        }
        await this.failSuspicious(stillActive, `Engram health-check injection failed: ${asError(error)}`, "failed");
        return;
      }
    }
  }

  /**
   * One identity per scheduled check, stable across every re-offer of it. The
   * scheduled time is derived from the last checkpoint rather than read from
   * the row, because `markEngramHealthCheckSent` clears `next_health_check_at`
   * and the deadline moves. Putting the deadline in the key would mint a new
   * identity on each extension and duplicate the check into the transcript,
   * which is exactly what the key exists to stop.
   */
  private healthCheckIdempotencyKey(queue: EngramQueueItem): string {
    const scheduledAt =
      (queue.lastCheckpointAt ?? queue.startedAt ?? 0) + ENGRAM_HEALTH_CHECK_INTERVAL_MINUTES * 60_000;
    return `engram-health:${queue.id}:${scheduledAt}`;
  }

  private async deliverHealthCheck(adapter: EngramRuntimeAdapter, queue: EngramQueueItem): Promise<void> {
    const idempotencyKey = this.healthCheckIdempotencyKey(queue);
    await adapter.injectHealthCheck({
      sessionKey: queue.sessionKey!,
      idempotencyKey,
      message: "Gateway health check: confirm this Engram pass is healthy, or report the blocking error.",
      // Minted against the CURRENT deadline. The capability is bound to that
      // exact value, so every re-offer after an extension needs a fresh one;
      // the delivery is a duplicate by key and replaces the stored capability.
      admission: createEngramHealthAdmission(
        {
          queueId: queue.id,
          sessionKey: queue.sessionKey!,
          leaseOwner: this.ownerId,
          healthCheckDeadline: queue.healthCheckDeadline!,
          idempotencyKey,
          now: this.now,
        },
        this.db,
      ),
    });
  }

  /**
   * A health check went unanswered. On its own that is not evidence of a stall
   * (old tracker #627): the typed turn can only join the run between model
   * turns, and one long generation blocks it for minutes. The deciding signal
   * is the run's own activity. A session that is still writing is alive, so
   * the reply window rolls forward and the probe is offered again; a session
   * that has been silent for ENGRAM_RUN_IDLE_LIMIT_MS is not, and is faulted
   * saying exactly that. Wall clock throughout -- the first fix counted ticks.
   *
   * Returns true when it raised a failure episode and the caller must stop.
   */
  private async settleMissedHealthCheck(
    adapter: EngramRuntimeAdapter,
    missed: EngramQueueItem,
    now: number,
  ): Promise<boolean> {
    const idleMs = now - (await this.lastRunActivityAt(adapter, missed));
    if (idleMs >= ENGRAM_RUN_IDLE_LIMIT_MS) {
      const failure = engramRunSilentFailure(missed.slug, idleMs);
      await this.failSuspicious(missed, failure.reason, "timed_out", failure, missed.slug, failure);
      return true;
    }
    let extended: EngramQueueItem;
    try {
      extended = extendEngramHealthCheckDeadline({ queueId: missed.id, leaseOwner: this.ownerId, now }, this.db);
    } catch (error) {
      // The row moved underneath us (checkpointed, completed, faulted). The
      // next tick reads whatever it became.
      log.debug(`Engram health-check deadline was not extended: ${asError(error)}`);
      return false;
    }
    log.info(
      `Engram health check unanswered but the run is active; holding the reply window open: ` +
        `queueId=${missed.id} slug=${missed.slug} idleSeconds=${Math.round(idleMs / 1000)}`,
    );
    try {
      await withTimeout(() => this.deliverHealthCheck(adapter, extended), {
        timeoutMs: HEALTH_CHECK_INJECTION_TIMEOUT_MS,
        label: "Engram health-check re-injection",
      });
    } catch (error) {
      // The probe is opportunistic now; failing to re-offer it is not a fault.
      log.warn(`Engram health-check re-injection failed: ${asError(error)}`);
    }
    return false;
  }

  /**
   * The run's own durable stamps are the floor, so a missing session record
   * can neither make a young run look ancient nor keep a dead one alive.
   */
  private async lastRunActivityAt(adapter: EngramRuntimeAdapter, queue: EngramQueueItem): Promise<number> {
    let sessionActivity: number | null = null;
    if (queue.sessionKey) {
      try {
        sessionActivity = await adapter.sessionActivityAt(queue.sessionKey);
      } catch (error) {
        log.warn(`Engram session activity unavailable: ${asError(error)}`);
      }
    }
    return Math.max(sessionActivity ?? 0, queue.lastCheckpointAt ?? 0, queue.startedAt ?? 0);
  }

  private async dispatchAvailable(): Promise<void> {
    if (!this.started || this.failureEpisode || this.healthFailClosedReason || this.hasAcceptedGlobalFaultIntent()) {
      return;
    }
    const admission: AdmissionFreshness = hasDueEngramWork(this.now(), this.db) ? "fresh" : "cached";
    const { pause, maxConcurrent } = await this.resolveDispatchState(admission);
    this.lastPause = pause;
    if (
      pause.paused ||
      !this.started ||
      this.failureEpisode ||
      this.healthFailClosedReason ||
      this.hasAcceptedGlobalFaultIntent()
    ) {
      return;
    }

    while (
      this.started &&
      !this.failureEpisode &&
      !this.healthFailClosedReason &&
      !this.hasAcceptedGlobalFaultIntent()
    ) {
      const claimed = claimNextEngram(maxConcurrent, this.ownerId, LAUNCH_LEASE_MS, this.now(), this.db);
      if (!claimed) {
        return;
      }
      await this.launchClaim(claimed);
      if (this.failureEpisode || this.healthFailClosedReason) {
        return;
      }
    }
  }

  private invalidateActiveLaunches(reason: string): void {
    this.controlGeneration += 1;
    this.controlCancellationReason = reason;
    for (const queueId of new Set([...this.completionIntents.keys(), ...this.operationGates.keys()])) {
      this.clearRunGuards(queueId);
    }
  }

  private launchCancellationReason(generation: number, slug: string): string | null {
    if (generation !== this.controlGeneration) {
      return this.controlCancellationReason ?? "Engram launch was cancelled by the coordinator.";
    }
    if (!this.started) {
      return "Engram coordinator stopped before launch completed.";
    }
    if (this.failureEpisode) {
      return "Engram launch was cancelled by the global safety response.";
    }
    const settings = getEngramCoordinatorSettings(this.db);
    if (!settings.enabled || settings.circuitDisabledAt !== null) {
      return "Engram was switched off before launch completed.";
    }
    const memory = getEngramMemorySettings(slug, this.db);
    if (!memory) {
      return "The target Memory Space was removed before launch completed.";
    }
    if (!memory.sleepEnabled) {
      return "Sleep was switched off for this Memory Space.";
    }
    return null;
  }

  private async cancelClaimWithoutFailure(
    claimed: EngramQueueItem,
    reason: string,
    sessionMayExist: boolean,
  ): Promise<void> {
    if (sessionMayExist) {
      try {
        await this.abortSessionsBounded(
          reason,
          new Set([engramSleepSessionKey(claimed.slug, claimed.id)]),
          "Engram failed-launch session abort",
        );
      } catch (error) {
        log.warn(`failed to abort a late Engram launch: ${asError(error)}`);
      }
    }
    try {
      cancelActiveEngram(claimed.id, reason, this.db);
    } catch (error) {
      log.warn(`failed to settle cancelled Engram launch ${claimed.id}: ${asError(error)}`);
    }
  }

  private async launchClaim(claimed: EngramQueueItem): Promise<void> {
    const generation = this.controlGeneration;
    let sessionMayExist = false;
    let adapter: EngramRuntimeAdapter;
    try {
      adapter = this.runtimeAdapter();
    } catch (error) {
      await this.failSuspicious(claimed, `Engram runtime disappeared: ${asError(error)}`, "failed");
      return;
    }

    try {
      const launchMemory = getEngramMemorySettings(claimed.slug, this.db);
      if (!launchMemory) {
        await this.cancelClaimWithoutFailure(
          claimed,
          "The target Memory Space was removed before launch completed.",
          sessionMayExist,
        );
        return;
      }
      const baseline = await this.maintainMemoryBaseline({
        memory: launchMemory,
        adapter,
        now: this.now(),
        force: true,
        trigger: claimed,
      });
      if (baseline !== "ready") {
        if (this.activeQueueItems().some((item) => item.id === claimed.id)) {
          await this.cancelClaimWithoutFailure(
            claimed,
            "Memory Space baseline maintenance must complete before Engram can run.",
            sessionMayExist,
          );
        }
        return;
      }
      let targetBinding: EngramTargetBinding;
      let pending: Awaited<ReturnType<EngramRuntimeAdapter["inspectPending"]>>;
      try {
        targetBinding = await adapter.resolveTargetBinding(claimed.slug);
        pending = await adapter.inspectPending(claimed.slug, targetBinding);
      } catch (error) {
        await this.handlePreflightFailure({
          slug: claimed.slug,
          error,
          context: "Engram target preflight failed before launch",
          trigger: claimed,
        });
        return;
      }
      let cancellation = this.launchCancellationReason(generation, claimed.slug);
      if (cancellation) {
        await this.cancelClaimWithoutFailure(claimed, cancellation, sessionMayExist);
        return;
      }
      const currentMemory = getEngramMemorySettings(claimed.slug, this.db);
      if (!currentMemory) {
        await this.cancelClaimWithoutFailure(
          claimed,
          "The target Memory Space was removed before launch completed.",
          sessionMayExist,
        );
        return;
      }
      pending = withRequiredInitialCleanup(currentMemory, pending);
      if (!pending.hasWork) {
        cancelActiveEngram(claimed.id, "No pending work remained at launch time.", this.db);
        return;
      }
      const admissionBudget = resolveEngramAdmissionBudget(this.contextWindowTokens());
      const batch = selectEngramAdmissionBatch(pending, admissionBudget);
      const previousLastStartedAt = currentMemory.lastStartedAt;
      const sessionKey = engramSleepSessionKey(claimed.slug, claimed.id);
      const launchLeaseExpiresAt = this.now() + LAUNCH_LEASE_MS;
      const prepared = prepareEngramLaunch(
        {
          queueId: claimed.id,
          sessionKey,
          targetBinding,
          pendingSnapshot: batch.pending.pendingKeys,
          leaseOwner: this.ownerId,
          leaseExpiresAt: launchLeaseExpiresAt,
        },
        this.db,
      );
      cancellation = this.launchCancellationReason(generation, claimed.slug);
      if (cancellation) {
        await this.cancelClaimWithoutFailure(claimed, cancellation, sessionMayExist);
        return;
      }
      sessionMayExist = true;
      const admittedPending = {
        ...batch.pending,
        hasWork: prepared.pendingSnapshot.length > 0,
        pendingKeys: prepared.pendingSnapshot,
      };
      let launched: { agentRunId: string };
      try {
        launched = await adapter.launch({
          slug: claimed.slug,
          sessionKey,
          triggerKind: claimed.triggerKind,
          reason: claimed.reason,
          pending: admittedPending,
          targetBinding,
          admission: createEngramLaunchAdmission(
            {
              queueId: claimed.id,
              sessionKey,
              leaseOwner: this.ownerId,
              expiresAt: launchLeaseExpiresAt,
              now: this.now,
            },
            this.db,
          ),
        });
      } catch (error) {
        const launchCancellation = this.launchCancellationReason(generation, claimed.slug);
        if (launchCancellation) {
          await this.cancelClaimWithoutFailure(claimed, launchCancellation, sessionMayExist);
          return;
        }
        const parsed = parseEngramFailureFromError(error);
        if (parsed?.scope === "system") {
          await this.failSuspicious(prepared, `Engram launch failed: ${asError(error)}`, "failed", parsed);
          return;
        }
        if (isPermanentMemorySpaceFailure(parsed)) {
          await this.handlePreflightFailure({
            slug: prepared.slug,
            error,
            context: "Engram launch failed",
            trigger: prepared,
          });
          return;
        }
        // Pre-run launch refusal (T-1211): no run started, so park only this
        // Space with a short retry backoff (5m -> 30m cap) while feeding the
        // 4-Space systemic counter so a broken runtime still escalates.
        const reason = `Engram launch failed: ${asError(error)}`;
        await this.parkMemorySpace(
          { slug: prepared.slug, trigger: prepared },
          reason,
          parsed ?? engramLaunchRefusedFailure(prepared.slug, asError(error)),
          null,
          {
            cooldownProfile: "short",
            restoreLastStartedAt: previousLastStartedAt,
          },
        );
        return;
      }
      const bindingAfterLaunch = await adapter.resolveTargetBinding(claimed.slug);
      if (!sameTargetBinding(targetBinding, bindingAfterLaunch)) {
        const reason = "The target Memory Space binding changed while its Engram run was launching.";
        // Abort the launched session first; only if abort cannot be confirmed
        // does this escalate to the global path (T-1211).
        try {
          await this.abortSessionsBounded(reason, new Set([sessionKey]), "Engram target-local session abort");
        } catch (abortError) {
          await this.failSuspicious(
            prepared,
            `${reason} Engram could not confirm termination of its launched session: ${asError(abortError)}`,
            "failed",
          );
          return;
        }
        await this.parkMemorySpace(
          { slug: prepared.slug, trigger: prepared },
          reason,
          engramLaunchBindingChangedFailure(prepared.slug),
          null,
          {
            cooldownProfile: "short",
            restoreLastStartedAt: previousLastStartedAt,
            skipSessionAbort: true,
          },
        );
        return;
      }
      cancellation = this.launchCancellationReason(generation, claimed.slug);
      if (cancellation) {
        await this.cancelClaimWithoutFailure(claimed, cancellation, sessionMayExist);
        return;
      }
      markEngramRunning(
        {
          queueId: claimed.id,
          runId: claimed.id,
          agentRunId: launched.agentRunId,
          leaseOwner: this.ownerId,
        },
        this.db,
      );
      if (batch.truncated) {
        this.batchTruncatedRuns.add(claimed.id);
      }
      this.watchRun(claimed.id, sessionKey, launched.agentRunId, adapter);
    } catch (error) {
      const cancellation = this.launchCancellationReason(generation, claimed.slug);
      if (cancellation) {
        await this.cancelClaimWithoutFailure(claimed, cancellation, sessionMayExist);
        return;
      }
      await this.failSuspicious(claimed, `Engram launch failed: ${asError(error)}`, "failed");
    }
  }

  private watchRun(queueId: string, sessionKey: string, agentRunId: string, adapter: EngramRuntimeAdapter): void {
    if (this.runWatchers.has(queueId)) {
      return;
    }
    const watcher = withoutCallerScopes(() =>
      (async () => {
        let watchedAgentRunId = agentRunId;
        let completionNudged = false;
        while (this.started) {
          const beforeWait = getActiveEngramBySession(sessionKey, this.db);
          if (!beforeWait || beforeWait.id !== queueId || !beforeWait.agentRunId) {
            return;
          }
          if (beforeWait.agentRunId !== watchedAgentRunId) {
            watchedAgentRunId = beforeWait.agentRunId;
          }
          let result: Awaited<ReturnType<EngramRuntimeAdapter["waitForRun"]>>;
          try {
            result = await adapter.waitForRun(watchedAgentRunId, RUN_WATCH_POLL_MS);
          } catch (error) {
            result = { status: "error", error: asError(error) };
          }
          if (result.status === "timeout" && result.waitExpired === true) {
            continue;
          }
          const active = getActiveEngramBySession(sessionKey, this.db);
          if (!active || active.id !== queueId || !active.agentRunId) {
            return;
          }
          if (active.agentRunId !== watchedAgentRunId) {
            watchedAgentRunId = active.agentRunId;
            continue;
          }
          const completion = this.completionIntents.get(queueId);
          const gate = this.operationGates.get(queueId);
          if (!completion && gate && gate.activeLeaseIds.size > 0 && gate.phase === "open") {
            await new Promise<void>((resolve) => setTimeout(resolve, CONTINUATION_ADOPTION_GRACE_MS));
            continue;
          }
          if (result.status !== "ok" || completion?.agentRunId !== watchedAgentRunId || !completion.outcome) {
            if (result.status === "ok") {
              if (
                !completionNudged &&
                !this.stopping &&
                adapter.nudgeCompletion &&
                this.isLiveOwnedRun(active) &&
                active.leaseExpiresAt !== null
              ) {
                completionNudged = true;
                try {
                  const idempotencyKey = `engram-completion-nudge:${active.id}`;
                  const admission = createEngramLaunchAdmission(
                    {
                      queueId: active.id,
                      sessionKey,
                      leaseOwner: this.ownerId,
                      expiresAt: active.leaseExpiresAt,
                      now: this.now,
                    },
                    this.db,
                  );
                  const nudged = await adapter.nudgeCompletion({
                    slug: active.slug,
                    sessionKey,
                    idempotencyKey,
                    admission,
                  });
                  adoptEngramContinuationRun(
                    {
                      queueId: active.id,
                      sessionKey,
                      previousAgentRunId: watchedAgentRunId,
                      agentRunId: nudged.agentRunId,
                      leaseOwner: this.ownerId,
                      now: this.now(),
                    },
                    this.db,
                  );
                  watchedAgentRunId = nudged.agentRunId;
                  this.emitUpdate();
                  continue;
                } catch (nudgeError) {
                  log.warn(`Engram completion nudge failed for ${JSON.stringify(active.slug)}: ${asError(nudgeError)}`);
                }
              }
              this.clearRunGuards(queueId);
              // The session ended cleanly and never made the completion call,
              // even after the one-shot nudge when available (#710, T-1213).
              // A command that errored stays on the global path below.
              await this.failUnverifiedCompletion(active, "Engram session ended without verified completion");
              return;
            }
            this.clearRunGuards(queueId);
            const why = ownRunFailureReason(watchedAgentRunId, result.error);
            const detail = why ? `: ${why}` : "";
            // The command itself errored (a provider transport failure, say):
            // classified so the operator reads a recoverable state and the
            // cooldown reschedules the run, not an ambiguous unverified end.
            await this.failSuspicious(
              active,
              `Engram session ended without verified completion${detail}`,
              "failed",
              engramRunErroredFailure(active.slug, why),
            );
            return;
          }

          const outcome = completion.outcome;
          if (!completion.persisted) {
            this.clearRunGuards(queueId);
            await this.failSuspicious(
              active,
              "Engram session ended before its accepted completion result was durably persisted.",
              "failed",
            );
            return;
          }
          if (outcome.status !== "faulted") {
            let finalBinding: EngramTargetBinding;
            try {
              finalBinding = await adapter.resolveTargetBinding(active.slug);
            } catch (error) {
              this.clearRunGuards(queueId);
              await this.failSuspicious(
                active,
                `Engram target binding could not be verified at settlement: ${asError(error)}`,
                "failed",
              );
              return;
            }
            if (!sameTargetBinding(active.targetBinding, finalBinding)) {
              this.clearRunGuards(queueId);
              await this.failSuspicious(
                active,
                "Engram target binding changed before the completed run settled.",
                "failed",
              );
              return;
            }
          }
          if (outcome.status === "faulted") {
            try {
              await this.settleAcceptedFault(active, completion);
            } catch (error) {
              await this.failClosedCoordinator(error, "Engram could not safely settle an accepted failure");
            }
            return;
          }
          const wasBatchTruncated = this.batchTruncatedRuns.has(queueId);
          this.clearRunGuards(queueId);

          let run: EngramRun;
          try {
            run = finishEngramRun(
              {
                runId: active.id,
                status: outcome.status,
                pendingAfter: outcome.pendingAfter,
                pendingSnapshotAfter: outcome.pendingSnapshotAfter,
                cleanupCompleted: outcome.cleanupCompleted,
                summary: outcome.summary,
                heldBackNotes: outcome.heldBackNotes,
              },
              this.db,
            );
          } catch (error) {
            await this.failSuspicious(
              active,
              `Engram completion could not be persisted after command settlement: ${asError(error)}`,
              "failed",
            );
            return;
          }
          if (outcome.heldBackNotes && outcome.heldBackNotes.length > 0) {
            await this.notifyHeldBackNotes(active.slug, outcome.heldBackNotes);
          }
          const initialCleanupIncomplete =
            active.pendingSnapshot.includes(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY) &&
            outcome.cleanupCompleted !== true;
          if (!initialCleanupIncomplete) {
            try {
              recordEngramProbationarySuccess({ runStartedAt: run.startedAt, now: this.now() }, this.db);
            } catch (error) {
              // The run is already durably complete. Leaving probation in place is
              // conservative and must not turn a successful pass into a global fault.
              log.warn(`failed to record Engram probationary success: ${asError(error)}`);
            }
          }
          this.requeueBatchTailIfNeeded({ active, run, outcome, wasBatchTruncated });
          this.emitUpdate();
          this.kick();
          return;
        }
      })().finally(() => {
        this.batchTruncatedRuns.delete(queueId);
        this.zeroProgressRetriedRuns.delete(queueId);
        this.runWatchers.delete(queueId);
      }),
    );
    this.runWatchers.set(queueId, watcher);
  }

  private async resolveDispatchState(admission: AdmissionFreshness = "fresh"): Promise<{
    pause: EngramDispatchPause;
    maxConcurrent: number;
  }> {
    if (this.healthFailClosedReason) {
      return {
        pause: unavailablePause(this.healthFailClosedReason),
        maxConcurrent: 1,
      };
    }
    if (this.hasAcceptedGlobalFaultIntent()) {
      return {
        pause: unavailablePause("An Engram fault was accepted and is waiting for its gateway command to settle."),
        maxConcurrent: 1,
      };
    }
    const settings = getEngramCoordinatorSettings(this.db);
    if (settings.circuitDisabledAt !== null) {
      return {
        pause: {
          paused: true,
          code: "circuit_disabled",
          reason: settings.circuitDisabledReason ?? "Engram is disabled after repeated failures.",
        },
        maxConcurrent: 1,
      };
    }
    if (!settings.enabled) {
      return {
        pause: { paused: true, code: "disabled", reason: "Engram is switched off." },
        maxConcurrent: settings.maxConcurrent,
      };
    }
    if (settings.operatorPaused) {
      return {
        pause: {
          paused: true,
          code: "operator_paused",
          reason: "Engram is paused by an operator.",
        },
        maxConcurrent: settings.maxConcurrent,
      };
    }
    if (this.inventoryScanFailureReason) {
      return {
        pause: this.failedInventoryPause(this.inventoryScanFailureReason),
        maxConcurrent: 1,
      };
    }
    const now = this.now();
    if (settings.cooldownUntil !== null && settings.cooldownUntil > now) {
      return {
        pause: {
          paused: true,
          code: "cooldown",
          reason: `Engram is in its safety cooldown until ${new Date(settings.cooldownUntil).toISOString()}.`,
        },
        maxConcurrent: 1,
      };
    }
    if (this.startedAt !== null && now < this.startedAt + this.startupGraceMs) {
      return {
        pause: {
          paused: true,
          code: "startup_grace",
          reason: "Engram waits five minutes after gateway startup before starting sleep runs.",
        },
        maxConcurrent: 1,
      };
    }
    let providerReadiness =
      this.cachedProviderReadiness &&
      (admission === "cached" || now - this.cachedProviderReadiness.at < PROVIDER_READINESS_CACHE_MS)
        ? this.cachedProviderReadiness.value
        : null;
    if (!providerReadiness) {
      const revision = this.modelAdmissionRevision;
      const value = await this.sharedProviderReadiness(revision);
      if (revision !== this.modelAdmissionRevision) {
        return this.resolveDispatchState(admission);
      }
      this.cachedProviderReadiness = { at: this.now(), value };
      providerReadiness = value;
    }
    if (!providerReadiness.ready) {
      return {
        pause: {
          paused: true,
          code: "provider_unavailable",
          reason: providerReadiness.reason ?? "Engram is waiting for a connected model provider.",
        },
        maxConcurrent: 1,
      };
    }
    try {
      this.runtimeAdapter();
    } catch (error) {
      return {
        pause: unavailablePause(`Engram runtime is unavailable: ${asError(error)}`),
        maxConcurrent: 1,
      };
    }
    if (this.diskSafeguardActive()) {
      return {
        pause: {
          paused: true,
          code: "resource_pressure",
          reason: "Engram starts are paused by the disk safeguard.",
        },
        maxConcurrent: 1,
      };
    }

    const governor = this.governorStatus();
    const governorEnforced = governor.enabled && governor.mode === "enforce";
    if (
      settings.pauseOnResourcePressure &&
      governorEnforced &&
      (governor.posture === "shed" || governor.posture === "halt")
    ) {
      return {
        pause: {
          paused: true,
          code: "resource_pressure",
          reason: `Engram starts are paused while resource posture is ${governor.posture}.`,
        },
        maxConcurrent: 1,
      };
    }

    if (settings.pauseOnLowCapacity) {
      let capacity =
        this.cachedCapacity && (admission === "cached" || now - this.cachedCapacity.at < CAPACITY_CACHE_MS)
          ? this.cachedCapacity.value
          : null;
      if (!capacity) {
        const revision = this.modelAdmissionRevision;
        const value = await this.sharedCapacity(revision, settings.capacityReservePercent);
        if (revision !== this.modelAdmissionRevision) {
          return this.resolveDispatchState(admission);
        }
        this.cachedCapacity = { at: this.now(), value };
        capacity = value;
      }
      if (capacity.paused) {
        return {
          pause: {
            paused: true,
            code: "low_capacity",
            reason: capacity.reason,
          },
          maxConcurrent: 1,
        };
      }
    }

    const probationary = settings.probationAfterAt !== null;
    const conserve = settings.pauseOnResourcePressure && governorEnforced && governor.posture === "conserve";
    return {
      pause: { paused: false, code: null, reason: null },
      maxConcurrent: probationary || conserve ? 1 : settings.maxConcurrent,
    };
  }

  /**
   * One readiness check at a time per admission revision: a caller that asks
   * while one is out shares its answer, so the two 5s ticks and a status read
   * landing together load the auth-profile store once, not three times.
   */
  private sharedProviderReadiness(revision: number): Promise<EngramProviderReadinessDecision> {
    const current = this.readinessInFlight;
    if (current?.revision === revision) {
      return current.decision;
    }
    const flight: ReadinessFlight = {
      revision,
      decision: Promise.resolve()
        .then(() => this.providerReadinessDecision())
        .catch(
          (): EngramProviderReadinessDecision => ({
            ready: false,
            provider: null,
            reason: "Engram is waiting for a connected model provider.",
          }),
        )
        .finally(() => {
          if (this.readinessInFlight === flight) {
            this.readinessInFlight = null;
          }
        }),
    };
    this.readinessInFlight = flight;
    return flight.decision;
  }

  /** As `sharedProviderReadiness`, for the capacity check, per reserve. */
  private sharedCapacity(revision: number, reservePercent: number): Promise<EngramCapacityDecision> {
    const current = this.capacityInFlight;
    if (current?.revision === revision && current.reservePercent === reservePercent) {
      return current.decision;
    }
    const flight: CapacityFlight = {
      revision,
      reservePercent,
      decision: Promise.resolve()
        .then(() => this.capacityDecision(reservePercent))
        .finally(() => {
          if (this.capacityInFlight === flight) {
            this.capacityInFlight = null;
          }
        }),
    };
    this.capacityInFlight = flight;
    return flight.decision;
  }

  private activeQueueItems(): EngramQueueItem[] {
    return listActiveEngramQueueItems(this.db);
  }

  private async abortSessionsBounded(
    reason: string,
    sessionKeys?: ReadonlySet<string>,
    label = "Engram session abort",
  ): Promise<void> {
    await withTimeout(
      () =>
        Promise.resolve(
          sessionKeys === undefined
            ? this.abortAllEngramSessions(reason)
            : this.abortAllEngramSessions(reason, sessionKeys),
        ),
      { timeoutMs: TARGET_ABORT_TIMEOUT_MS, label },
    );
  }

  private hasAcceptedGlobalFaultIntent(): boolean {
    // A fault confined to one Space, permanent or parkable, settles for that
    // Space alone, so it does not hold up the others' dispatch (#775).
    return [...this.completionIntents.values()].some(
      (intent) =>
        intent.outcome?.status === "faulted" &&
        !isPermanentMemorySpaceFailure(intent.outcome.failure) &&
        !isParkableMemorySpaceFailure(intent.outcome.failure),
    );
  }

  private isLiveOwnedRun(item: EngramQueueItem | null | undefined): item is EngramQueueItem {
    return (
      !!item &&
      item.status === "running" &&
      item.leaseOwner === this.ownerId &&
      item.leaseExpiresAt !== null &&
      item.leaseExpiresAt > this.now()
    );
  }

  private async failClosedCoordinator(error: unknown, context: string): Promise<void> {
    if (this.healthFailClosedReason) {
      return;
    }
    const reason = `${context}: ${asError(error)}`;
    this.healthFailClosedReason = reason;
    this.lastPause = unavailablePause(reason);
    this.invalidateActiveLaunches(reason);

    let active: EngramQueueItem[] = [];
    try {
      active = this.activeQueueItems();
    } catch (listError) {
      log.warn(`failed to read active Engrams during health fail-safe: ${asError(listError)}`);
    }

    let settings: EngramCoordinatorSettings | null = null;
    let failureEpisodeNotified = false;
    let failureEpisodeContained = false;
    const trigger = active[0];
    if (trigger) {
      try {
        const episode = await this.failSuspicious(trigger, reason, "failed");
        settings = episode.settings;
        failureEpisodeNotified = episode.applied;
        failureEpisodeContained = episode.applied;
      } catch (persistenceError) {
        log.warn(`failed to persist the Engram health failure episode: ${asError(persistenceError)}`);
        try {
          settings = recordEngramSuspiciousFailure({ reason, now: this.now() }, this.db).settings;
        } catch (circuitError) {
          log.warn(`failed to persist the Engram health safety cooldown: ${asError(circuitError)}`);
        }
      }
      if (!failureEpisodeContained) {
        await Promise.resolve()
          .then(() => this.abortSessionsBounded(reason, undefined, "Engram coordinator fail-safe session abort"))
          .catch((abortError) => {
            log.warn(`failed to abort Engram sessions after coordinator failure: ${asError(abortError)}`);
          });
      }
    } else {
      try {
        settings = recordEngramSuspiciousFailure({ reason, now: this.now() }, this.db).settings;
      } catch (circuitError) {
        log.warn(`failed to persist the Engram health safety cooldown: ${asError(circuitError)}`);
      }
      await Promise.resolve()
        .then(() => this.abortSessionsBounded(reason, undefined, "Engram health fail-safe session abort"))
        .catch((abortError) => {
          log.warn(`failed to abort Engram sessions after health supervisor failure: ${asError(abortError)}`);
        });
    }

    if (settings && !failureEpisodeNotified) {
      await this.notifyFault(trigger?.slug ?? "engram", reason, settings);
    }
    this.emitUpdate();
  }

  private async settleAcceptedFault(trigger: EngramQueueItem, intent: EngramCompletionIntent): Promise<void> {
    const outcome = intent.outcome;
    if (!outcome || outcome.status !== "faulted") {
      throw new Error("engram_fault_intent_missing");
    }
    if (!intent.settlement) {
      intent.settlement = Promise.resolve().then(() => this.applyAcceptedFault(trigger, outcome));
    }
    await intent.settlement;
  }

  private async failUnsafeLocalIsolation(
    trigger: EngramQueueItem,
    reason: string,
    failure: EngramFailureClassification,
  ): Promise<void> {
    const episode = await this.failSuspicious(trigger, reason, "failed", undefined, trigger.slug, failure);
    if (!episode.applied) {
      await this.failUnscoped(trigger.slug, reason, failure);
    }
  }

  private async pruneHeldBackNotes(adapter: EngramRuntimeAdapter, memory: EngramMemorySettings): Promise<void> {
    if (memory.heldBackNotes.length === 0 || !adapter.existingHeldBackPaths) {
      return;
    }
    try {
      const existing = new Set(
        await adapter.existingHeldBackPaths(
          memory.slug,
          memory.heldBackNotes.map((note) => note.path),
        ),
      );
      const remaining = memory.heldBackNotes.filter((note) => existing.has(note.path));
      if (remaining.length !== memory.heldBackNotes.length) {
        setEngramMemoryHeldBackNotes(memory.slug, remaining, this.now(), this.db);
      }
    } catch {
      // Conservative: keep recorded held-back notes when the check fails.
    }
  }

  private async notifyHeldBackNotes(slug: string, notes: readonly EngramHeldBackNote[]): Promise<void> {
    if (notes.length === 0) {
      return;
    }
    const label = notes.length === 1 ? "1 note was" : `${notes.length} notes were`;
    const listing = notes.map((note) => `${note.name} (${note.path}): ${note.reason}`).join("; ");
    try {
      await this.notifyOperator({
        kind: "memory_advisory",
        slug,
        code: "intake_safety_held_back",
        reason:
          `${label} held back because ${notes.length === 1 ? "it looks" : "they look"} unsafe to index: ${listing}. ` +
          "Rewrite without the unsafe details and move back to the inbox, or move out of the index. Sleep continues for other notes.",
      });
    } catch (error) {
      log.warn(`Engram held-back advisory notification failed: ${asError(error)}`);
    }
  }

  private async settleIntakeSafetySetAside(
    trigger: EngramQueueItem,
    outcome: EngramCompletionOutcome,
    failure: EngramFailureClassification,
  ): Promise<boolean> {
    const adapter = this.runtimeAdapter();
    let currentBinding: EngramTargetBinding;
    try {
      currentBinding = await adapter.resolveTargetBinding(trigger.slug);
    } catch {
      return false;
    }
    const current = trigger.sessionKey ? getActiveEngramBySession(trigger.sessionKey, this.db) : null;
    if (!this.isLiveOwnedRun(current) || current.id !== trigger.id) {
      return false;
    }
    if (
      !sameTargetBinding(trigger.targetBinding, current.targetBinding) ||
      !sameTargetBinding(trigger.targetBinding, currentBinding) ||
      !trigger.targetBinding ||
      trigger.targetBinding.indexedRoot === "." ||
      trigger.targetBinding.indexedRoot === ENGRAM_HELD_BACK_DIR
    ) {
      return false;
    }
    let pending: Awaited<ReturnType<EngramRuntimeAdapter["inspectPending"]>>;
    try {
      pending = await adapter.inspectPending(trigger.slug, trigger.targetBinding, {
        admittedPendingKeys: trigger.pendingSnapshot,
      });
    } catch {
      return false;
    }
    const heldAt = new Date(this.now()).toISOString();
    const heldBackNotes: EngramHeldBackNote[] = [...(outcome.heldBackNotes ?? [])];
    const admittedInbox = new Set(trigger.pendingSnapshot.filter((key) => key.startsWith("inbox:")));
    const remainingAdmittedInbox = pending.pendingKeys.filter((key) => admittedInbox.has(key));
    let remainingKeys = [...pending.pendingKeys];

    if (heldBackNotes.length === 0 && remainingAdmittedInbox.length === 1 && adapter.setAsideInboxItem) {
      const inboxKey = remainingAdmittedInbox[0];
      const inboxFileName = inboxKey.slice("inbox:".length);
      try {
        const moved = await adapter.setAsideInboxItem({
          slug: trigger.slug,
          targetBinding: trigger.targetBinding,
          inboxFileName,
        });
        heldBackNotes.push({
          name: moved.name,
          path: moved.path,
          reason: failure.reason,
          heldAt,
        });
        remainingKeys = remainingKeys.filter((key) => key !== inboxKey);
      } catch (error) {
        log.warn(
          `Engram could not set aside safety-refused note ${JSON.stringify(inboxFileName)} in ${JSON.stringify(trigger.slug)}: ${asError(error)}`,
        );
        return false;
      }
    }

    if (heldBackNotes.length === 0) {
      return false;
    }

    const cleanupRequired = trigger.pendingSnapshot.some(
      (key) => key === MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY || key === ENGRAM_PERIODIC_CLEANUP_PENDING_KEY,
    );
    const cleanupCompleted = cleanupRequired ? (outcome.cleanupCompleted ?? false) : undefined;
    const status = remainingKeys.length > 0 ? "partial" : "completed";
    try {
      this.clearRunGuards(trigger.id);
      finishEngramRun(
        {
          runId: trigger.id,
          status,
          pendingAfter: remainingKeys.length,
          pendingSnapshotAfter: remainingKeys,
          ...(cleanupCompleted !== undefined ? { cleanupCompleted } : {}),
          summary: outcome.summary,
          heldBackNotes,
          now: this.now(),
        },
        this.db,
      );
    } catch (error) {
      log.warn(`Engram could not settle safety set-aside for ${JSON.stringify(trigger.slug)}: ${asError(error)}`);
      return false;
    }

    if (trigger.sessionKey) {
      try {
        await this.abortSessionsBounded(
          failure.reason,
          new Set([trigger.sessionKey]),
          "Engram safety set-aside session abort",
        );
      } catch (error) {
        log.warn(`Engram safety set-aside session abort failed: ${asError(error)}`);
      }
    }
    await this.notifyHeldBackNotes(trigger.slug, heldBackNotes);
    this.emitUpdate();
    this.kick();
    return true;
  }

  private async applyAcceptedFault(trigger: EngramQueueItem, outcome: EngramCompletionOutcome): Promise<void> {
    if (outcome.failure?.scope === "memory_space" && outcome.failure.category === "intake_safety") {
      // A note refused for safety is set aside (kept unindexed, flagged and
      // reported) so sleep continues for the rest of the Space instead of
      // permanently switching sleep off (T-1213).
      const settled = await this.settleIntakeSafetySetAside(trigger, outcome, outcome.failure);
      if (settled) {
        return;
      }
      // If multiple inbox items remained and the model did not isolate which
      // one was unsafe, park only this Space rather than disabling sleep.
      this.clearRunGuards(trigger.id);
      await this.parkMemorySpace(
        { slug: trigger.slug, trigger },
        outcome.message,
        { ...outcome.failure, permanence: "unknown" },
        outcome.pendingSnapshotAfter ?? null,
      );
      return;
    }
    if (isParkableMemorySpaceFailure(outcome.failure)) {
      // Confined to this Space but not certainly permanent: park this Space
      // alone, and let the systemic counter decide whether enough Spaces have
      // failed the same way to pause everyone (#775).
      this.clearRunGuards(trigger.id);
      await this.parkMemorySpace(
        { slug: trigger.slug, trigger },
        outcome.message,
        outcome.failure,
        outcome.pendingSnapshotAfter ?? null,
      );
      return;
    }
    if (!isPermanentMemorySpaceFailure(outcome.failure)) {
      // The run told us what was still pending; carry it through so the row
      // records it. Status stays "failed" -- whether an accepted fault should
      // read `faulted` instead is an open question on old tracker #644 and is
      // not being decided in passing here.
      await this.failSuspicious(
        trigger,
        outcome.message,
        "failed",
        outcome.failure,
        undefined,
        undefined,
        outcome.pendingSnapshotAfter ?? null,
      );
      return;
    }

    const failure = outcome.failure;
    let currentBinding: EngramTargetBinding;
    try {
      currentBinding = await this.runtimeAdapter().resolveTargetBinding(trigger.slug);
    } catch (error) {
      await this.failUnsafeLocalIsolation(
        trigger,
        `Engram could not verify the target before isolating a permanent Memory Space fault: ${asError(error)}`,
        failure,
      );
      return;
    }
    const current = trigger.sessionKey ? getActiveEngramBySession(trigger.sessionKey, this.db) : null;
    if (!this.isLiveOwnedRun(current) || current.id !== trigger.id) {
      return;
    }
    if (
      !sameTargetBinding(trigger.targetBinding, current.targetBinding) ||
      !sameTargetBinding(trigger.targetBinding, currentBinding)
    ) {
      await this.failUnsafeLocalIsolation(
        trigger,
        "Engram target binding changed before a permanent Memory Space fault could be isolated.",
        failure,
      );
      return;
    }

    const faultAt = this.now();
    try {
      this.clearRunGuards(trigger.id);
      finishEngramRun(
        {
          runId: trigger.id,
          status: "faulted",
          pendingAfter: outcome.pendingAfter,
          pendingSnapshotAfter: outcome.pendingSnapshotAfter,
          cleanupCompleted: outcome.cleanupCompleted,
          summary: outcome.summary,
          error: failure.reason,
          failure,
          disableSpace: true,
          now: faultAt,
        },
        this.db,
      );
    } catch (error) {
      await this.failUnsafeLocalIsolation(
        trigger,
        `Engram could not safely isolate a permanent Memory Space fault: ${asError(error)}`,
        failure,
      );
      return;
    }

    if (trigger.sessionKey) {
      try {
        await this.abortSessionsBounded(
          failure.reason,
          new Set([trigger.sessionKey]),
          "Engram target-local session abort",
        );
      } catch (error) {
        await this.failUnscoped(
          trigger.slug,
          `Engram could not confirm termination of a locally faulted session: ${asError(error)}`,
          failure,
        );
        return;
      }
    }
    try {
      await this.notifyOperator({
        kind: "memory_fault",
        slug: trigger.slug,
        reason: failure.reason,
        faultAt,
        scope: failure.scope,
        permanence: failure.permanence,
        category: failure.category,
        code: failure.code,
        remediation: failure.remediation,
      });
    } catch (error) {
      log.warn(`Engram Memory Space fault notification failed: ${asError(error)}`);
    }
    this.emitUpdate();
    this.kick();
  }

  /**
   * The session ended cleanly without the verified-completion call
   * (old tracker #710). Fail closed for THIS Memory Space: it is parked like
   * any other fault confined to one Space. Until this existed the branch took
   * the global episode and one quiet model on one space parked memory work
   * everywhere for a day.
   *
   * Only the clean end is scoped. A run whose command errored reaches the
   * same branch with `: <error>` appended and keeps the global episode: the
   * run failed, which is a different failure from a model skipping a call.
   */
  private async failUnverifiedCompletion(trigger: EngramQueueItem, reason: string): Promise<void> {
    await this.parkMemorySpace(
      { slug: trigger.slug, trigger },
      reason,
      engramUnverifiedCompletionFailure(trigger.slug),
    );
  }

  /**
   * Park one Memory Space after a fault confined to it that is not certainly
   * permanent (#710, #775): settle its run as failed, give the space its own
   * backed-off cooldown, stop its own session and tell the operator. The
   * coordinator row and the sibling runs are left alone, unless this park
   * makes the fault systemic: then the store has already taken the global
   * path in the same transaction and this finishes it. Without a `trigger`
   * (a check that failed before any run, #13) there is no run to settle or
   * session to stop, and a Space already parked is left as it is.
   *
   * Every step that cannot be confirmed escalates to the global path exactly
   * as the permanent-fault isolation does, so the fail-closed guarantee is
   * never weaker than before. True when the fault stayed confined to this
   * Space (or nothing needed doing); false when it went global.
   */
  private async parkMemorySpace(
    target: { slug: string; trigger?: EngramQueueItem },
    reason: string,
    failure: EngramFailureClassification,
    pendingSnapshotAfter: readonly string[] | null = null,
    options?: {
      cooldownProfile?: EngramMemoryParkCooldownProfile;
      restoreLastStartedAt?: string | null;
      skipSessionAbort?: boolean;
    },
  ): Promise<boolean> {
    const { slug, trigger } = target;
    if (this.failureEpisode) {
      await this.failureEpisode;
      return false;
    }
    let parked: EngramMemorySpaceParkResult;
    try {
      parked = trigger
        ? recordEngramMemorySpaceCooldown(
            {
              triggerQueueId: trigger.id,
              reason,
              failure,
              pendingSnapshotAfter,
              cooldownProfile: options?.cooldownProfile,
              restoreLastStartedAt: options?.restoreLastStartedAt,
              now: this.now(),
            },
            this.db,
          )
        : recordEngramMemorySpaceScanCooldown({ slug, failure, now: this.now() }, this.db);
    } catch (error) {
      const parkFailure = `Engram could not park Memory Space ${JSON.stringify(slug)}: ${asError(error)}`;
      if (trigger) {
        await this.failSuspicious(trigger, parkFailure, "failed", failure);
      } else {
        await this.failUnscoped(slug, parkFailure, failure);
      }
      return false;
    }
    if (!parked.applied || parked.cooldownUntil === null || parked.signature === null) {
      return true;
    }
    if (parked.systemic) {
      await this.finishSystemicPause(slug, failure, parked.signature, parked.systemic);
      return false;
    }
    if (trigger?.sessionKey && !options?.skipSessionAbort) {
      try {
        await this.abortSessionsBounded(reason, new Set([trigger.sessionKey]), "Engram target-local session abort");
      } catch (error) {
        await this.failUnscoped(
          slug,
          `Engram could not confirm termination of a parked Memory Space's session: ${asError(error)}`,
          failure,
        );
        return false;
      }
    }
    try {
      await this.notifyOperator({
        kind: "memory_cooldown",
        slug,
        reason,
        cooldownUntil: parked.cooldownUntil,
        failure,
        consecutiveParks: parked.consecutiveParks,
        sameFailureSpaces: parked.sameFailureSlugs.length,
        systemicLimit: ENGRAM_SYSTEMIC_FAILURE_SPACE_LIMIT,
        parkedSpaces: parked.parkedSpaces.length,
        anyFailureLimit: ENGRAM_SYSTEMIC_ANY_FAILURE_SPACE_LIMIT,
        windowMs: ENGRAM_SYSTEMIC_FAILURE_WINDOW_MS,
      });
    } catch (error) {
      log.warn(`Engram Memory Space cooldown notification failed: ${asError(error)}`);
    }
    this.emitUpdate();
    this.kick();
    return true;
  }

  /**
   * The store has already paused sleep everywhere in the park's transaction:
   * siblings cancelled, the global cooldown opened, the streak advanced. What
   * is left happens outside the database, under the same `failureEpisode`
   * guard an ordinary episode holds so a concurrent failure waits for it.
   */
  private async finishSystemicPause(
    slug: string,
    failure: EngramFailureClassification,
    signature: string,
    systemic: NonNullable<EngramMemorySpaceParkResult["systemic"]>,
  ): Promise<void> {
    this.invalidateActiveLaunches(systemic.reason);
    this.failureEpisode = (async () => {
      await Promise.resolve()
        .then(() => this.abortSessionsBounded(systemic.reason, undefined, "Engram systemic-pause session abort"))
        .catch((error) => {
          log.warn(`failed to abort Engram sessions after a systemic pause: ${asError(error)}`);
        });
      try {
        await this.notifyOperator({
          kind: "systemic_fault",
          basis: systemic.basis,
          slug,
          reason: systemic.reason,
          signature: systemic.basis === "same_failure" ? signature : null,
          spaces: systemic.spaces.map((space) => ({ ...space })),
          windowMs: ENGRAM_SYSTEMIC_FAILURE_WINDOW_MS,
          cooldownUntil: systemic.settings.cooldownUntil,
          consecutiveFailures: systemic.settings.consecutiveFailures,
          globallyDisabled: systemic.settings.circuitDisabledAt !== null,
          failure,
        });
      } catch (error) {
        log.warn(`Engram systemic pause notification failed: ${asError(error)}`);
      }
      this.emitUpdate();
      return { applied: true, settings: systemic.settings };
    })();
    try {
      await this.failureEpisode;
    } finally {
      this.failureEpisode = null;
      this.kick();
    }
  }

  private async failSuspicious(
    trigger: EngramQueueItem,
    reason: string,
    status: "failed" | "timed_out",
    failure?: EngramFailureClassification,
    noticeSlug?: string,
    noticeFailure?: EngramFailureClassification,
    /**
     * Only for a fault the run itself accepted, where the run told us what was
     * still pending. A lease sweep or a stalled run has nothing to offer here
     * and must keep passing nothing (old tracker #644).
     */
    pendingSnapshotAfter?: readonly string[] | null,
  ): Promise<EngramFailureEpisodeResult> {
    if (this.failureEpisode) {
      return await this.failureEpisode;
    }
    if (!this.activeQueueItems().some((item) => item.id === trigger.id)) {
      return { applied: false, settings: getEngramCoordinatorSettings(this.db) };
    }
    this.invalidateActiveLaunches(reason);
    this.failureEpisode = this.applyFailureEpisode(
      trigger,
      reason,
      status,
      failure,
      noticeSlug,
      noticeFailure,
      pendingSnapshotAfter,
    );
    try {
      return await this.failureEpisode;
    } finally {
      this.failureEpisode = null;
      this.kick();
    }
  }

  private async failUnscoped(
    slug: string,
    reason: string,
    failure?: EngramFailureClassification,
  ): Promise<EngramCoordinatorSettings> {
    const concurrentEpisode = this.failureEpisode;
    if (concurrentEpisode) {
      return (await concurrentEpisode).settings;
    }
    const active = this.activeQueueItems()[0];
    if (active) {
      const episode = await this.failSuspicious(active, reason, "failed", undefined, slug, failure);
      if (episode.applied) {
        return episode.settings;
      }
    }
    const followingEpisode = this.failureEpisode;
    if (followingEpisode) {
      return (await followingEpisode).settings;
    }
    this.invalidateActiveLaunches(reason);
    this.failureEpisode = (async () => {
      let settings: EngramCoordinatorSettings;
      try {
        settings = recordEngramSuspiciousFailure({ reason, now: this.now() }, this.db).settings;
      } finally {
        await Promise.resolve()
          .then(() => this.abortSessionsBounded(reason, undefined, "Engram global fail-safe session abort"))
          .catch((error) => {
            log.warn(`failed to abort Engram sessions after an unscoped fault: ${asError(error)}`);
          });
      }
      await this.notifyFault(slug, reason, settings, failure);
      this.emitUpdate();
      return { applied: true, settings };
    })();
    try {
      return (await this.failureEpisode).settings;
    } finally {
      this.failureEpisode = null;
      this.kick();
    }
  }

  private async failRecoveredLaunch(
    slug: string,
    reason: string,
    failure?: EngramFailureClassification,
  ): Promise<EngramCoordinatorSettings> {
    if (this.failureEpisode) {
      return (await this.failureEpisode).settings;
    }
    this.invalidateActiveLaunches(reason);
    this.failureEpisode = this.applyRecoveredLaunchFailure(slug, reason, failure);
    try {
      return (await this.failureEpisode).settings;
    } finally {
      this.failureEpisode = null;
      this.kick();
    }
  }

  private async applyRecoveredLaunchFailure(
    slug: string,
    reason: string,
    failure?: EngramFailureClassification,
  ): Promise<EngramFailureEpisodeResult> {
    const settings = getEngramCoordinatorSettings(this.db);
    await Promise.resolve()
      .then(() => this.abortSessionsBounded(reason, undefined, "Engram recovered-launch session abort"))
      .catch((error) => {
        log.warn(`failed to abort active Engram sessions: ${asError(error)}`);
      });
    await this.notifyFault(slug, reason, settings, failure);
    this.emitUpdate();
    return { applied: true, settings };
  }

  private async applyFailureEpisode(
    trigger: EngramQueueItem,
    reason: string,
    status: "failed" | "timed_out",
    failure?: EngramFailureClassification,
    noticeSlug?: string,
    noticeFailure?: EngramFailureClassification,
    pendingSnapshotAfter?: readonly string[] | null,
  ): Promise<EngramFailureEpisodeResult> {
    let transition: ReturnType<typeof recordEngramFailureEpisode>;
    try {
      transition = recordEngramFailureEpisode(
        {
          triggerQueueId: trigger.id,
          reason,
          status,
          failure,
          pendingSnapshotAfter,
          now: this.now(),
        },
        this.db,
      );
    } catch (error) {
      await Promise.resolve()
        .then(() => this.abortSessionsBounded(reason, undefined, "Engram global fail-safe session abort"))
        .catch((error) => {
          log.warn(`failed to abort active Engram sessions: ${asError(error)}`);
        });
      throw error;
    }
    if (!transition.applied) {
      return { applied: false, settings: transition.settings };
    }
    await Promise.resolve()
      .then(() => this.abortSessionsBounded(reason, undefined, "Engram global fail-safe session abort"))
      .catch((error) => {
        log.warn(`failed to abort active Engram sessions: ${asError(error)}`);
      });
    await this.notifyFault(noticeSlug ?? trigger.slug, reason, transition.settings, noticeFailure ?? failure);
    this.emitUpdate();
    return { applied: true, settings: transition.settings };
  }

  private async notifyFault(
    slug: string,
    reason: string,
    settings: EngramCoordinatorSettings,
    failure?: EngramFailureClassification,
  ): Promise<void> {
    try {
      await this.notifyOperator({
        kind: "global_fault",
        slug,
        reason,
        cooldownUntil: settings.cooldownUntil,
        consecutiveFailures: settings.consecutiveFailures,
        globallyDisabled: settings.circuitDisabledAt !== null,
        ...(failure ? { failure } : {}),
      });
    } catch (error) {
      log.warn(`Engram operator notification failed: ${asError(error)}`);
    }
  }

  private buildCoreBridge(): RegisteredEngramCoreBridge {
    return {
      getActiveTarget: (caller) => this.getActiveTarget(caller),
      beginOperation: (caller) => this.beginOperation(caller),
      assertOperationActive: (leaseId) => this.assertOperationActive(leaseId),
      endOperation: (leaseId) => this.endOperation(leaseId),
      completeSleep: (input) => this.completeSleep(input),
      settlePersistedSleepCompletion: (caller) => this.settlePersistedSleepCompletion(caller),
      checkpointEngramSleep: (input) => this.checkpointSleep(input),
      triggerEngramSleep: ({ slug }) => this.trigger(slug),
      getEngramMemoryStates: (slugs) => this.getMemoryStates(slugs),
      getEngramMemorySettings: (slug) => getEngramMemorySettings(slug, this.db),
      deleteEngramMemorySpace: (slug) => this.deleteMemory(slug),
      updateEngramMemorySettings: (slug, patch) => this.updateMemorySettings(slug, patch),
      getEngramCoordinatorStatus: (input) => this.snapshot(input),
    };
  }

  getActiveTarget(caller: EngramCallerContext) {
    if (this.stopping || caller.agentId !== ENGRAM_AGENT_ID || !caller.sessionKey) {
      return null;
    }
    const active = getActiveEngramBySession(caller.sessionKey, this.db);
    return this.isLiveOwnedRun(active) && active.targetBinding
      ? {
          slug: active.slug,
          sessionKey: caller.sessionKey,
          targetBinding: active.targetBinding,
          pendingSnapshot: active.pendingSnapshot,
        }
      : null;
  }

  beginOperation(caller: EngramCallerContext): EngramOperationLease {
    const target = this.getActiveTarget(caller);
    if (!target) {
      throw new Error("engram_active_target_not_found");
    }
    const active = getActiveEngramBySession(target.sessionKey, this.db);
    if (!active) {
      throw new Error("engram_active_target_not_found");
    }
    let gate = this.operationGates.get(active.id);
    if (!gate) {
      gate = { phase: "open", activeLeaseIds: new Set(), drainWaiters: new Set() };
      this.operationGates.set(active.id, gate);
    }
    if (gate.phase !== "open" || this.completionIntents.has(active.id)) {
      throw new Error("engram_completion_in_progress");
    }
    const id = randomUUID();
    gate.activeLeaseIds.add(id);
    this.operationLeases.set(id, { queueId: active.id, target });
    return { id, target };
  }

  async assertOperationActive(leaseId: string, options?: { verifyBinding?: boolean }): Promise<void> {
    const id = leaseId.trim();
    const lease = this.operationLeases.get(id);
    const queueId = lease?.queueId;
    const gate = queueId ? this.operationGates.get(queueId) : null;
    const active = lease ? getActiveEngramBySession(lease.target.sessionKey, this.db) : null;
    if (
      !queueId ||
      !lease ||
      !gate ||
      gate.phase === "revoked" ||
      !gate.activeLeaseIds.has(id) ||
      !active ||
      active.id !== queueId ||
      !this.isLiveOwnedRun(active)
    ) {
      if (queueId && gate?.phase !== "revoked") {
        this.clearRunGuards(queueId);
      }
      throw new Error("engram_operation_lease_revoked");
    }
    if (options?.verifyBinding === false) {
      return;
    }

    let currentBinding: EngramTargetBinding;
    try {
      currentBinding = await this.runtimeAdapter().resolveTargetBinding(active.slug);
    } catch (error) {
      await this.failSuspicious(
        active,
        `Engram target binding could not be verified before a workspace mutation: ${asError(error)}`,
        "failed",
      );
      throw new Error("engram_operation_lease_revoked", { cause: error });
    }

    const currentLease = this.operationLeases.get(id);
    const currentGate = this.operationGates.get(queueId);
    const currentActive = getActiveEngramBySession(lease.target.sessionKey, this.db);
    if (
      currentLease !== lease ||
      !currentGate ||
      currentGate.phase === "revoked" ||
      !currentGate.activeLeaseIds.has(id) ||
      !currentActive ||
      currentActive.id !== queueId ||
      !this.isLiveOwnedRun(currentActive)
    ) {
      if (currentGate?.phase !== "revoked") {
        this.clearRunGuards(queueId);
      }
      throw new Error("engram_operation_lease_revoked");
    }
    if (!sameTargetBinding(lease.target.targetBinding, currentBinding)) {
      await this.failSuspicious(currentActive, "Engram target binding changed before a workspace mutation.", "failed");
      throw new Error("engram_operation_lease_revoked");
    }
  }

  async prepareSessionInputAdmission(leaseId: string, idempotencyKey: string): Promise<object> {
    const id = leaseId.trim();
    await this.assertOperationActive(id);
    const lease = this.operationLeases.get(id);
    if (!lease) {
      throw new Error("engram_operation_lease_revoked");
    }
    const active = getActiveEngramBySession(lease.target.sessionKey, this.db);
    if (!this.isLiveOwnedRun(active) || active.id !== lease.queueId || !active.leaseExpiresAt) {
      throw new Error("engram_operation_lease_revoked");
    }
    return createEngramContinuationAdmission(
      {
        queueId: active.id,
        sessionKey: lease.target.sessionKey,
        leaseOwner: this.ownerId,
        expiresAt: active.leaseExpiresAt,
        idempotencyKey,
        now: this.now,
      },
      this.db,
    );
  }

  adoptSessionInputRun(sessionKey: string, agentRunId: string): boolean {
    const active = getActiveEngramBySession(sessionKey, this.db);
    if (!this.isLiveOwnedRun(active) || !active.agentRunId) {
      return false;
    }
    const gate = this.operationGates.get(active.id);
    if (!gate || gate.phase !== "open" || gate.activeLeaseIds.size === 0) {
      return false;
    }
    adoptEngramContinuationRun(
      {
        queueId: active.id,
        sessionKey,
        previousAgentRunId: active.agentRunId,
        agentRunId,
        leaseOwner: this.ownerId,
        now: this.now(),
      },
      this.db,
    );
    this.emitUpdate();
    return true;
  }

  endOperation(leaseId: string): void {
    const id = leaseId.trim();
    const lease = this.operationLeases.get(id);
    if (!lease) {
      return;
    }
    this.operationLeases.delete(id);
    const { queueId } = lease;
    const gate = this.operationGates.get(queueId);
    if (!gate) {
      return;
    }
    gate.activeLeaseIds.delete(id);
    if (gate.activeLeaseIds.size === 0) {
      const state = gate.phase === "revoked" ? "revoked" : "drained";
      for (const resolve of gate.drainWaiters) {
        resolve(state);
      }
      gate.drainWaiters.clear();
      if (gate.phase === "revoked") {
        this.operationGates.delete(queueId);
      }
    }
  }

  private closeOperationGate(queueId: string): Promise<boolean> {
    let gate = this.operationGates.get(queueId);
    if (!gate) {
      gate = { phase: "open", activeLeaseIds: new Set(), drainWaiters: new Set() };
      this.operationGates.set(queueId, gate);
    }
    if (gate.phase === "revoked") {
      return Promise.resolve(false);
    }
    gate.phase = "completing";
    if (gate.activeLeaseIds.size === 0) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => gate.drainWaiters.add((state) => resolve(state === "drained")));
  }

  private requeueBatchTailIfNeeded(params: {
    active: EngramQueueItem;
    run: EngramRun;
    outcome: EngramCompletionOutcome;
    wasBatchTruncated: boolean;
  }): void {
    const { active, run, outcome, wasBatchTruncated } = params;
    if (!wasBatchTruncated || outcome.status !== "partial" || (outcome.pendingAfter ?? 0) <= 0) {
      return;
    }
    try {
      const now = this.now();
      const memory = getEngramMemorySettings(active.slug, this.db);
      if (!memory?.sleepEnabled || (memory.cooldownUntil !== null && memory.cooldownUntil > now)) {
        return;
      }
      const settings = getEngramCoordinatorSettings(this.db);
      const intervalMinutes = Math.max(
        ENGRAM_MINIMUM_START_INTERVAL_MINUTES,
        Math.trunc(settings.minStartIntervalMinutes),
      );
      const startedAt = parsedTime(memory.lastStartedAt) ?? run.startedAt;
      const notBeforeAt = Math.max(now, startedAt + intervalMinutes * 60_000);
      const hasInboxRemaining = (outcome.pendingSnapshotAfter ?? []).some((key) => key.startsWith("inbox:"));
      enqueueEngram(
        {
          slug: active.slug,
          triggerKind: "automatic",
          reason: hasInboxRemaining ? "files" : "zone",
          priority: hasInboxRemaining ? 30 : 10,
          notBeforeAt,
        },
        this.db,
      );
    } catch (error) {
      // The run is already durably complete; failing to schedule the follow-up
      // batch (e.g. Space disabled or removed concurrently) must not fault it.
      log.warn(`failed to re-queue remaining Engram batch for ${active.slug}: ${asError(error)}`);
    }
  }

  private clearRunGuards(queueId: string): void {
    this.batchTruncatedRuns.delete(queueId);
    this.zeroProgressRetriedRuns.delete(queueId);
    this.completionIntents.delete(queueId);
    const gate = this.operationGates.get(queueId);
    if (!gate) {
      return;
    }
    gate.phase = "revoked";
    for (const resolve of gate.drainWaiters) {
      resolve("revoked");
    }
    gate.drainWaiters.clear();
    if (gate.activeLeaseIds.size === 0) {
      this.operationGates.delete(queueId);
    }
  }

  async checkpointSleep(input: EngramSleepCheckpointInput): Promise<EngramSleepCheckpointResult> {
    if (this.healthFailClosedReason) {
      throw new Error("engram_health_supervisor_unavailable");
    }
    const target = this.getActiveTarget(input.caller);
    if (!target) {
      throw new Error("engram_active_target_not_found");
    }
    const active = getActiveEngramBySession(target.sessionKey, this.db);
    if (!active) {
      throw new Error("engram_active_target_not_found");
    }
    const gate = this.operationGates.get(active.id);
    if (gate?.phase === "completing" || this.completionIntents.has(active.id)) {
      throw new Error("engram_completion_in_progress");
    }
    let currentBinding: EngramTargetBinding;
    try {
      currentBinding = await this.runtimeAdapter().resolveTargetBinding(active.slug);
    } catch (error) {
      const reason = `Engram target binding could not be verified: ${asError(error)}`;
      await this.failSuspicious(active, reason, "failed");
      throw new Error(reason, { cause: error });
    }
    if (!sameTargetBinding(active.targetBinding, currentBinding)) {
      const reason = "Engram target binding changed during the active sleep run.";
      await this.failSuspicious(active, reason, "failed");
      throw new Error(reason);
    }
    const current = getActiveEngramBySession(target.sessionKey, this.db);
    if (!this.isLiveOwnedRun(current) || current.id !== active.id) {
      this.clearRunGuards(active.id);
      throw new Error("engram_active_target_not_found");
    }
    if (current.healthCheckDeadline === null && current.nextHealthCheckAt !== null) {
      return {
        slug: active.slug,
        status: "not_due",
        nextHealthCheckAt: current.nextHealthCheckAt,
      };
    }
    let checkpoint: EngramQueueItem;
    try {
      checkpoint = recordEngramCheckpoint({ queueId: active.id, leaseOwner: this.ownerId, now: this.now() }, this.db);
    } catch (error) {
      const reread = getActiveEngramBySession(target.sessionKey, this.db);
      if (
        this.isLiveOwnedRun(reread) &&
        reread.id === active.id &&
        reread.healthCheckDeadline === null &&
        reread.nextHealthCheckAt !== null
      ) {
        return {
          slug: active.slug,
          status: "not_due",
          nextHealthCheckAt: reread.nextHealthCheckAt,
        };
      }
      throw error;
    }
    this.emitUpdate();
    return {
      slug: active.slug,
      status: "recorded",
      checkpointedAt: checkpoint.lastCheckpointAt!,
      nextHealthCheckAt: checkpoint.nextHealthCheckAt!,
    };
  }

  async completeSleep(input: EngramSleepCompletionInput): Promise<EngramSleepCompletionResult> {
    const target = this.getActiveTarget(input.caller);
    if (!target) {
      return {
        slug: "unknown",
        status: "rejected",
        pendingBefore: 0,
        pendingAfter: null,
        message: "No active coordinator-owned Engram target matches this session.",
      };
    }
    const active = getActiveEngramBySession(target.sessionKey, this.db);
    const inactivePendingBefore = active?.pendingSnapshot.length ?? 0;
    if (!this.isLiveOwnedRun(active)) {
      return {
        slug: target.slug,
        status: "rejected",
        pendingBefore: inactivePendingBefore,
        pendingAfter: null,
        message: "This Engram run is no longer active.",
      };
    }
    const pendingBefore = active.pendingSnapshot.length;
    if (!active.agentRunId) {
      return {
        slug: active.slug,
        status: "rejected",
        pendingBefore,
        pendingAfter: null,
        message: "This Engram run has no active gateway command to settle.",
      };
    }
    if (this.completionIntents.has(active.id)) {
      return {
        slug: active.slug,
        status: "rejected",
        pendingBefore,
        pendingAfter: null,
        message: "Completion was already accepted and is waiting for command settlement.",
      };
    }

    const cleanupCompleted = typeof input.cleanupCompleted === "boolean" ? input.cleanupCompleted : undefined;

    // Close non-completion tool admission before waiting for any already
    // running calls. Verification begins only after those calls have drained,
    // so the accepted pending snapshot cannot be invalidated by a parallel
    // workspace mutation from the same model batch.
    const intent: EngramCompletionIntent = {
      agentRunId: active.agentRunId,
      completionToolCallId:
        typeof input.toolCallId === "string" && input.toolCallId.trim() ? input.toolCallId.trim() : null,
      outcome: null,
      persisted: false,
      settlement: null,
    };
    this.completionIntents.set(active.id, intent);
    const operationsDrained = await this.closeOperationGate(active.id);
    if (!operationsDrained) {
      return {
        slug: active.slug,
        status: "rejected",
        pendingBefore,
        pendingAfter: null,
        message: "This Engram run stopped before completion could be accepted.",
      };
    }
    const accept = (outcome: EngramCompletionOutcome): EngramSleepCompletionResult => {
      const current = getActiveEngramBySession(target.sessionKey, this.db);
      if (
        this.completionIntents.get(active.id) !== intent ||
        !current ||
        current.id !== active.id ||
        !this.isLiveOwnedRun(current) ||
        current.agentRunId !== intent.agentRunId
      ) {
        if (this.completionIntents.get(active.id) === intent) {
          this.clearRunGuards(active.id);
        }
        return {
          slug: active.slug,
          status: "rejected",
          pendingBefore,
          pendingAfter: null,
          message: "This Engram run stopped before completion could be accepted.",
        };
      }
      intent.outcome = {
        ...outcome,
        ...(cleanupCompleted !== undefined ? { cleanupCompleted } : {}),
      };
      void flushEngramFoldNotifications(active.slug);
      return {
        slug: active.slug,
        status: outcome.status,
        pendingBefore,
        pendingAfter: outcome.pendingAfter,
        message: outcome.message,
        ...(cleanupCompleted !== undefined ? { cleanupCompleted } : {}),
        ...(outcome.heldBackNotes?.length ? { heldBackNotes: outcome.heldBackNotes } : {}),
        ...(outcome.failure ? { failure: outcome.failure } : {}),
      };
    };

    const heldBackNotes = parseEngramHeldBackNotes(input.heldBack, new Date(this.now()).toISOString());
    const errorSupplied = typeof input.error === "string" && input.error.trim().length > 0;
    const failureSupplied = input.failure !== undefined;
    if (errorSupplied || failureSupplied) {
      const failure = !errorSupplied && failureSupplied ? parseEngramFailureClassification(input.failure) : null;
      const reason = failure?.reason ?? unclassifiedEngramFailureReason(input);
      return accept({
        status: "faulted",
        pendingAfter: null,
        pendingSnapshotAfter: null,
        summary: input.summary,
        ...(heldBackNotes.length > 0 ? { heldBackNotes } : {}),
        message: reason,
        ...(failure ? { failure } : {}),
      });
    }

    let pending;
    try {
      if (!active.targetBinding) {
        throw new Error("engram_target_binding_missing");
      }
      // The admitted keys are checked as such: a check reports a limited number
      // of each inbox's or zone's entries, and entries arriving during the run
      // could otherwise take the place of admitted, unhandled ones (#13).
      pending = await this.runtimeAdapter().inspectPending(active.slug, active.targetBinding, {
        admittedPendingKeys: active.pendingSnapshot,
      });
    } catch (error) {
      // Carry the classification through, exactly as the agent-supplied fault
      // above does. `applyAcceptedFault` isolates a permanent per-space fault
      // and escalates everything else, so dropping it here made a Space whose
      // root vanished mid-run cost the whole coordinator a cooldown.
      const failure = parseEngramFailureFromError(error);
      const reason = failure?.reason ?? `Engram completion could not verify pending work: ${asError(error)}`;
      return accept({
        status: "faulted",
        pendingAfter: null,
        pendingSnapshotAfter: null,
        summary: input.summary,
        message: reason,
        ...(failure ? { failure } : {}),
      });
    }
    const pendingAfter = pending.pendingKeys.length;
    const firstSleepCleanupRequired = active.pendingSnapshot.includes(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY);
    const periodicCleanupRequired = active.pendingSnapshot.includes(ENGRAM_PERIODIC_CLEANUP_PENDING_KEY);
    const cleanupRequired = firstSleepCleanupRequired || periodicCleanupRequired;
    const firstSleepCleanupStillDue = pending.pendingKeys.includes(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY);
    if (cleanupRequired && cleanupCompleted === undefined) {
      const reason = "Engram omitted cleanup_completed for an admitted cleanup pass.";
      return accept({
        status: "faulted",
        pendingAfter,
        pendingSnapshotAfter: [...pending.pendingKeys],
        summary: input.summary,
        message: reason,
        failure: engramSuspiciousCompletionFailure("cleanup_attestation_missing", reason),
      });
    }
    if (firstSleepCleanupRequired && cleanupCompleted === true && firstSleepCleanupStillDue) {
      const reason = "Engram reported cleanup complete while the first-sleep marker remains.";
      return accept({
        status: "faulted",
        pendingAfter,
        pendingSnapshotAfter: [...pending.pendingKeys],
        summary: input.summary,
        message: reason,
        failure: engramSuspiciousCompletionFailure("cleanup_marker_remains", reason),
      });
    }
    const isCleanupKey = (key: string) =>
      key === MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY || key === ENGRAM_PERIODIC_CLEANUP_PENDING_KEY;
    const admittedOrdinaryKeys = active.pendingSnapshot.filter((key) => !isCleanupKey(key));
    const pendingOrdinaryKeys = pending.pendingKeys.filter((key) => !isCleanupKey(key));
    if (
      admittedOrdinaryKeys.length > 0 &&
      !verifiedEngramProgress(admittedOrdinaryKeys, pendingOrdinaryKeys) &&
      !this.zeroProgressRetriedRuns.has(active.id)
    ) {
      const pendingSet = new Set(pending.pendingKeys);
      const inboxPrefix =
        target.targetBinding.indexedRoot === "." ? "inbox/" : `${target.targetBinding.indexedRoot}/inbox/`;
      const remainingInboxPaths = admittedOrdinaryKeys
        .filter((key) => key.startsWith("inbox:") && pendingSet.has(key))
        .map((key) => `${inboxPrefix}${key.slice("inbox:".length)}`);
      if (remainingInboxPaths.length > 0) {
        const current = getActiveEngramBySession(target.sessionKey, this.db);
        const gate = this.operationGates.get(active.id);
        if (
          this.completionIntents.get(active.id) !== intent ||
          gate?.phase !== "completing" ||
          current?.id !== active.id ||
          !this.isLiveOwnedRun(current) ||
          current.agentRunId !== intent.agentRunId
        ) {
          if (this.completionIntents.get(active.id) === intent) {
            this.clearRunGuards(active.id);
          }
          return {
            slug: active.slug,
            status: "rejected",
            pendingBefore,
            pendingAfter: null,
            message: "This Engram run stopped before completion could be accepted.",
          };
        }
        this.zeroProgressRetriedRuns.add(active.id);
        this.completionIntents.delete(active.id);
        gate.phase = "open";
        return {
          slug: active.slug,
          status: "retry",
          pendingBefore,
          pendingAfter,
          remainingInboxPaths,
          message:
            `None of the admitted inbox notes have been removed yet, so this run is still open. ` +
            `Still in the inbox: ${remainingInboxPaths.join(", ")}. ` +
            `Delete the ones you already filed (or move them out of the inbox), then call memory_system_sleep_complete again.`,
        };
      }
    }
    if (cleanupRequired) {
      if (periodicCleanupRequired && admittedOrdinaryKeys.length === 0) {
        const reason = "Engram periodic cleanup was admitted without ordinary pending work.";
        return accept({
          status: "faulted",
          pendingAfter,
          pendingSnapshotAfter: [...pending.pendingKeys],
          summary: input.summary,
          message: reason,
          failure: engramSuspiciousCompletionFailure("cleanup_admitted_without_work", reason),
        });
      }
      if (admittedOrdinaryKeys.length > 0 && !verifiedEngramProgress(admittedOrdinaryKeys, pendingOrdinaryKeys)) {
        const reason = "Engram completed cleanup without reducing any admitted inbox or zone work from the same run.";
        return accept({
          status: "faulted",
          pendingAfter,
          pendingSnapshotAfter: [...pending.pendingKeys],
          summary: input.summary,
          message: reason,
          failure: engramSuspiciousCompletionFailure("completion_no_progress", reason),
        });
      }
    }
    if (!cleanupRequired && !verifiedEngramProgress(active.pendingSnapshot, pending.pendingKeys)) {
      const reason = "Engram reported completion without a verified reduction in pending work.";
      // Say WHICH keys, and which of them arrived after the run was admitted.
      // Without this the fault is only diagnosable by reading the run's own
      // transcript on the instance, because the after-snapshot is not persisted
      // on a faulted finish (old tracker #644).
      const admitted = new Set(active.pendingSnapshot);
      const arrived = pending.pendingKeys.filter((key) => !admitted.has(key));
      log.warn(
        `${reason} slug=${active.slug} admitted=${active.pendingSnapshot.length} ` +
          `stillPending=${pending.pendingKeys.length} arrivedDuringRun=${arrived.length} ` +
          `arrived=${JSON.stringify(arrived.slice(0, 10))}`,
      );
      return accept({
        status: "faulted",
        pendingAfter,
        pendingSnapshotAfter: [...pending.pendingKeys],
        summary: input.summary,
        message: reason,
        failure: engramSuspiciousCompletionFailure("completion_no_progress", reason),
      });
    }

    const pendingSnapshotAfter = [...pending.pendingKeys];
    if (
      firstSleepCleanupRequired &&
      cleanupCompleted === false &&
      !pendingSnapshotAfter.includes(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY)
    ) {
      pendingSnapshotAfter.push(MEMORY_SPACE_NEW_ENGRAM_CLEANUP_PENDING_KEY);
    }
    if (
      periodicCleanupRequired &&
      cleanupCompleted === false &&
      !pendingSnapshotAfter.includes(ENGRAM_PERIODIC_CLEANUP_PENDING_KEY)
    ) {
      pendingSnapshotAfter.push(ENGRAM_PERIODIC_CLEANUP_PENDING_KEY);
    }
    const status = pendingSnapshotAfter.length > 0 ? "partial" : "completed";
    return accept({
      status,
      pendingAfter: pendingSnapshotAfter.length,
      pendingSnapshotAfter,
      summary: input.summary,
      ...(heldBackNotes.length > 0 ? { heldBackNotes } : {}),
      message:
        status === "completed"
          ? "Completion accepted with pending work cleared; the run will finish after this command settles."
          : "Verified progress accepted; the run will finish after this command settles, then remaining work can be queued again.",
    });
  }

  async settlePersistedSleepCompletion(caller: EngramCallerContext & { toolCallId?: string }): Promise<boolean> {
    if (this.stopping || caller.agentId !== ENGRAM_AGENT_ID || !caller.sessionKey) {
      return false;
    }
    const active = getActiveEngramBySession(caller.sessionKey, this.db);
    if (!this.isLiveOwnedRun(active) || !active.agentRunId) {
      return false;
    }
    const intent = this.completionIntents.get(active.id);
    const outcome = intent?.outcome;
    if (!intent || intent.agentRunId !== active.agentRunId || !outcome) {
      return false;
    }
    const persistedToolCallId =
      typeof caller.toolCallId === "string" && caller.toolCallId.trim() ? caller.toolCallId.trim() : null;
    if (!intent.completionToolCallId || !persistedToolCallId || intent.completionToolCallId !== persistedToolCallId) {
      return false;
    }
    intent.persisted = true;
    if (outcome.status === "faulted") {
      try {
        await this.settleAcceptedFault(active, intent);
      } catch (error) {
        await this.failClosedCoordinator(error, "Engram could not safely settle an accepted failure");
      }
    }
    return true;
  }

  async trigger(slug: string): Promise<EngramSleepTriggerResult> {
    const normalized = slug.trim();
    let memory = getEngramMemorySettings(normalized, this.db);
    const adapter = this.runtimeAdapter();
    let space: EngramLegacyMemorySpace | undefined;
    if (!memory) {
      const spaces = await adapter.listMemorySpaces();
      importLegacyEngramSettings(spaces, this.db);
      syncEngramMemoryInventory(spaces, this.db);
      memory = getEngramMemorySettings(normalized, this.db);
      space = spaces.find((candidate) => candidate.slug.trim() === normalized);
    }
    if (!memory) {
      throw new Error("engram_memory_space_not_found");
    }
    if (memory.heldBackNotes.length > 0 && adapter.existingHeldBackPaths) {
      await this.pruneHeldBackNotes(adapter, memory);
      memory = getEngramMemorySettings(normalized, this.db)!;
    }
    let reenabled = false;
    if (!memory.sleepEnabled && !memory.sleepDisabledByFault) {
      throw new Error("engram_memory_space_sleep_disabled");
    }
    if (memory.cooldownUntil !== null && memory.cooldownUntil > this.now()) {
      throw new Error(formatEngramMemorySpaceCooldownMessage(memory));
    }
    if (!memory.sleepEnabled) {
      // A permanent fault switched sleep off automatically; once the cause is
      // fixed, a manual trigger turns sleep back on and queues the run in one
      // step instead of refusing with engram_memory_space_sleep_disabled.
      // Any operator sleep toggle clears sleepDisabledByFault so an explicit
      // operator disable is never overridden by stale fault history.
      memory = updateEngramMemorySettings(normalized, { sleepEnabled: true }, this.db);
      reenabled = true;
    }
    const baseline = await this.maintainMemoryBaseline({
      memory,
      space,
      adapter,
      now: this.now(),
      force: true,
    });
    if (baseline !== "ready") {
      throw new Error("engram_memory_space_baseline_not_ready");
    }
    memory = getEngramMemorySettings(normalized, this.db)!;
    let inspected: PendingScanResult;
    try {
      inspected = await inspectPendingWithinDeadline(adapter, normalized);
    } catch (error) {
      const reason = `Engram pending-work scan failed during manual trigger: ${asError(error)}`;
      await this.handlePreflightFailure({
        slug: normalized,
        error,
        context: "Engram pending-work scan failed during manual trigger",
      });
      throw new Error(reason, { cause: error });
    }
    // Too slow to answer is the operator's to retry, not a fault (pending-scan.ts).
    if (!inspected.ok) {
      throw new Error("engram_memory_space_pending_scan_timed_out");
    }
    const pending = withRequiredInitialCleanup(memory, inspected.pending);
    if (!pending.hasWork) {
      if (reenabled) {
        this.emitUpdate();
      }
      throw new Error("engram_memory_space_has_no_pending_work");
    }
    const settings = getEngramCoordinatorSettings(this.db);
    const lastStarted = parsedTime(memory.lastStartedAt);
    const now = this.now();
    const notBeforeAt = Math.max(
      now,
      lastStarted === null ? now : lastStarted + Math.max(60, settings.minStartIntervalMinutes) * 60_000,
    );
    const item = enqueueEngram(
      {
        slug: normalized,
        triggerKind: "manual",
        reason: "manual",
        priority: 100,
        notBeforeAt,
      },
      this.db,
    );
    this.emitUpdate();
    this.kick();
    return {
      queueId: item.id,
      slug: item.slug,
      status: item.status,
      queuedAt: item.queuedAt,
      sessionKey: item.sessionKey,
      ...(reenabled ? { reenabled: true } : {}),
    };
  }

  async getMemoryStates(slugs: readonly string[]): Promise<EngramMemoryCoordinatorState[]> {
    const normalized = [...new Set(slugs.map((slug) => slug.trim()).filter(Boolean))];
    if (normalized.length === 0) {
      return [];
    }
    if (normalized.length > 200) {
      throw new Error("engram_slug_query_out_of_range");
    }

    let settings = listEngramMemorySettingsForSlugs(normalized, this.db);
    const known = new Set(settings.map((memory) => memory.slug));
    const missing = normalized.filter((slug) => !known.has(slug));
    if (missing.length > 0) {
      const spaces = await this.runtimeAdapter().listMemorySpaces();
      importLegacyEngramSettings(spaces, this.db);
      syncEngramMemoryInventory(spaces, this.db);
      settings = listEngramMemorySettingsForSlugs(normalized, this.db);
    }

    const settingsBySlug = new Map(settings.map((memory) => [memory.slug, memory]));
    const queueBySlug = new Map(listEngramQueueForSlugs(normalized, this.db).map((queue) => [queue.slug, queue]));
    return normalized.flatMap((slug) => {
      const memory = settingsBySlug.get(slug);
      if (!memory) {
        return [];
      }
      const queued = queueBySlug.get(slug);
      return [
        {
          settings: memory,
          queue: queued
            ? {
                id: queued.id,
                triggerKind: queued.triggerKind,
                reason: queued.reason,
                status: queued.status,
                queuedAt: queued.queuedAt,
                notBeforeAt: queued.notBeforeAt,
                startedAt: queued.startedAt,
                sessionKey: queued.sessionKey,
                agentRunId: queued.agentRunId,
              }
            : null,
        },
      ];
    });
  }

  updateSettings(
    patch: Partial<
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
    >,
  ): EngramCoordinatorSettings {
    const settings = updateEngramCoordinatorSettings(patch, this.db);
    if (patch.enabled === false) {
      const reason = "Engram was switched off by an operator.";
      this.invalidateActiveLaunches(reason);
      void this.abortSessionsBounded(reason, undefined, "Engram operator-disable session abort").catch((error) => {
        log.warn(`failed to abort Engram sessions after operator disable: ${asError(error)}`);
      });
      for (const item of this.activeQueueItems()) {
        try {
          cancelActiveEngram(item.id, reason, this.db);
        } catch (error) {
          log.warn(`failed to cancel Engram ${item.id} after operator disable: ${asError(error)}`);
        }
      }
    }
    this.invalidateModelAdmission();
    this.scanSoon();
    this.emitUpdate();
    this.kick();
    return settings;
  }

  clearCooldown(): EngramCoordinatorSettings {
    const settings = clearEngramCircuitCooldown(this.now(), this.db);
    this.emitUpdate();
    this.kick();
    return settings;
  }

  /**
   * The operator lifts one parked Memory Space early (#775). Its own pause,
   * counter entry and backoff go; a global cooldown still applies until it
   * is cleared too.
   */
  resumeMemorySpace(slug: string): EngramMemorySettings {
    const settings = clearEngramMemorySpaceCooldown(slug, this.now(), this.db);
    this.scanSoon();
    this.emitUpdate();
    this.kick();
    return settings;
  }

  reenable(): EngramCoordinatorSettings {
    const settings = reenableEngramCircuit(this.now(), this.db);
    this.emitUpdate();
    this.kick();
    return settings;
  }

  /**
   * Delete a Memory Space from the coordinator, settling anything in flight.
   *
   * Capture active session keys first, revoke run guards and remove the rows
   * before aborting in `finally`. That keeps the handle on live sessions even
   * if the store delete fails, stops `watchRun` from treating the expected
   * abort as a global fault, and revokes open mutation leases immediately.
   */
  async deleteMemory(slug: string): Promise<EngramMemoryDeletion> {
    const normalized = slug.trim();
    if (!normalized) {
      throw new Error("slug_required");
    }
    const reason = "The Memory Space was deleted.";
    const activeItems = this.activeQueueItems().filter((item) => item.slug === normalized);
    const sessionKeys = new Set(
      activeItems.map((item) => item.sessionKey).filter((key): key is string => Boolean(key)),
    );
    let result: EngramMemoryDeletion;
    try {
      for (const item of activeItems) {
        this.clearRunGuards(item.id);
      }
      result = deleteEngramMemory(normalized, reason, this.now(), this.db);
      this.emitUpdate();
    } finally {
      if (sessionKeys.size > 0) {
        try {
          await this.abortSessionsBounded(reason, sessionKeys, "Engram delete session abort");
        } catch (error) {
          log.warn(`failed to abort deleted Memory Space sessions for ${normalized}: ${asError(error)}`);
        }
      }
    }
    return result;
  }

  updateMemorySettings(slug: string, patch: EngramMemorySettingsPatch): EngramMemorySettings {
    const settings = updateEngramMemorySettings(slug, patch, this.db);
    if (patch.sleepEnabled === false) {
      const reason = "Sleep was switched off for this Memory Space by an operator.";
      const items = listEngramQueueForSlugs([settings.slug], this.db);
      const sessionKeys = new Set(
        items.flatMap((item) => (item.status !== "queued" && item.sessionKey ? [item.sessionKey] : [])),
      );
      if (sessionKeys.size > 0) {
        void this.abortSessionsBounded(reason, sessionKeys, "Engram Memory Space disable session abort").catch(
          (error) => {
            log.warn(`failed to abort disabled Memory Space sessions: ${asError(error)}`);
          },
        );
      }
      for (const item of items) {
        try {
          this.clearRunGuards(item.id);
          if (item.status === "queued") {
            cancelQueuedEngramById(item.id, this.db);
          } else {
            cancelActiveEngram(item.id, reason, this.db);
          }
        } catch (error) {
          log.warn(`failed to cancel disabled Memory Space queue item ${item.id}: ${asError(error)}`);
        }
      }
    }
    this.scanSoon();
    this.emitUpdate();
    this.kick();
    return settings;
  }

  listQueue(params: { limit?: number; offset?: number } = {}): EngramPage<EngramQueueItem> {
    return listEngramQueue(params, this.db);
  }

  cancelQueueItem(id: string): boolean {
    const cancelled = cancelQueuedEngramById(id, this.db);
    if (cancelled) {
      this.emitUpdate();
    }
    return cancelled;
  }

  listRuns(params: { limit?: number; offset?: number; slug?: string } = {}): EngramRunHistoryPage {
    return listEngramRuns(params, this.db);
  }

  /** The status a reader asks for: admission answers no older than their cache. */
  async snapshot(params: { memoryLimit?: number; memoryOffset?: number } = {}): Promise<EngramCoordinatorSnapshot> {
    return (await this.buildSnapshot(params, "fresh")).snapshot;
  }

  /**
   * The snapshot, and the key of what it was built from, taken in the same
   * synchronous stretch as its reads, so a write that lands after them moves
   * the key and is built next time.
   */
  private async buildSnapshot(
    params: { memoryLimit?: number; memoryOffset?: number },
    admission: AdmissionFreshness,
  ): Promise<{ snapshot: EngramCoordinatorSnapshot; key: string | null }> {
    const resolved = await this.resolveDispatchState(admission);
    this.lastPause = resolved.pause;
    const settings = getEngramCoordinatorSettings(this.db);
    const memories = listEngramMemorySettings(this.db);
    const limit = Math.max(1, Math.min(200, Math.trunc(params.memoryLimit ?? 50)));
    const offset = Math.max(0, Math.trunc(params.memoryOffset ?? 0));
    const selectedMemories = memories.slice(offset, offset + limit);
    const queueBySlug = new Map(
      listEngramQueueForSlugs(
        selectedMemories.map((memory) => memory.slug),
        this.db,
      ).map((item) => [item.slug, item.status]),
    );
    const items = selectedMemories.map((memory) => ({
      slug: memory.slug,
      title: memory.title,
      sleepEnabled: memory.sleepEnabled,
      thresholdFiles: memory.thresholdFiles,
      thresholdMinutes: memory.thresholdMinutes,
      discoveredAt: memory.discoveredAt,
      lastSleepAt: memory.lastSleepAt,
      lastStartedAt: memory.lastStartedAt,
      faultAt: memory.faultAt,
      faultReason: memory.faultReason,
      faultScope: memory.faultScope,
      faultPermanence: memory.faultPermanence,
      faultCategory: memory.faultCategory,
      faultCode: memory.faultCode,
      cooldownUntil: memory.cooldownUntil,
      parkSignature: memory.parkSignature,
      parkedAt: memory.parkedAt,
      consecutiveParks: memory.consecutiveParks,
      successfulRunsSinceCleanup: memory.successfulRunsSinceCleanup,
      lastCleanupAttemptAt: memory.lastCleanupAttemptAt,
      lastCleanupCompletedAt: memory.lastCleanupCompletedAt,
      heldBackNotes: memory.heldBackNotes,
      sleepDisabledByFault: memory.sleepDisabledByFault,
      queueStatus: queueBySlug.get(memory.slug) ?? null,
    }));
    const activeCount = countActiveEngrams(this.db);
    const queueTotal = listEngramQueue({ limit: 1 }, this.db).total;
    const snapshot: EngramCoordinatorSnapshot = {
      settings,
      circuit: circuitFromSettings(settings),
      pause: this.lastPause,
      activeCount,
      queuedCount: Math.max(0, queueTotal - activeCount),
      lastScanAt: this.lastScanAt,
      nextScanAt: this.nextScanAt,
      memorySpaces: {
        items,
        total: memories.length,
        hasMore: offset + items.length < memories.length,
        limit,
        offset,
      },
    };
    return { snapshot, key: this.updateKey() };
  }

  /** After a change the status may show: build the snapshot and broadcast it if it differs. */
  private emitUpdate(): void {
    this.updateRevision += 1;
    this.publishUpdate();
  }

  /** The 5s ticks' update: built only when something the snapshot is built from has moved. */
  private emitUpdateIfChanged(): void {
    if (!this.broadcast) {
      return;
    }
    const key = this.updateKey();
    if (key !== null && key === this.lastSnapshotKey) {
      return;
    }
    this.publishUpdate();
  }

  /** Null when the store's revision cannot be read: the caller then builds, as it always did. */
  private updateKey(): string | null {
    const storeRevision = readEngramStateRevision(this.db);
    if (storeRevision === null) {
      return null;
    }
    return JSON.stringify([
      this.updateRevision,
      storeRevision,
      this.lastPause,
      this.lastScanAt,
      this.nextScanAt,
      this.inventoryScanFailureReason,
      this.inventoryTryRunning,
      this.inventoryScanFailureReason !== null && isMaintenanceJobPaused(MEMORY_SPACE_SCAN_JOB),
      this.healthFailClosedReason,
      this.failureEpisode !== null,
      this.hasAcceptedGlobalFaultIntent(),
    ]);
  }

  private publishUpdate(): void {
    if (!this.broadcast) {
      return;
    }
    if (this.updateBroadcastPending) {
      this.updateRequested = true;
      return;
    }
    this.updateBroadcastPending = true;
    // The broadcast only tells the UI to refetch, and the status call it makes
    // asks for fresh admission answers, so the broadcast reuses those held.
    void this.buildSnapshot({ memoryLimit: 50 }, "cached")
      .then(({ snapshot, key }) => {
        this.lastSnapshotKey = key;
        const fingerprint = JSON.stringify(snapshot);
        if (fingerprint === this.lastBroadcastFingerprint) {
          return;
        }
        this.lastBroadcastFingerprint = fingerprint;
        this.broadcast?.("engram.coordinator.updated", snapshot, { dropIfSlow: true });
      })
      .catch((error) => log.warn(`Engram update broadcast failed: ${asError(error)}`))
      .finally(() => {
        this.updateBroadcastPending = false;
        if (this.updateRequested) {
          this.updateRequested = false;
          this.publishUpdate();
        }
      });
  }
}

let activeCoordinator: EngramCoordinator | null = null;

export async function startEngramCoordinator(deps: EngramCoordinatorDependencies): Promise<EngramCoordinator> {
  if (activeCoordinator) {
    await activeCoordinator.stop();
  }
  const coordinator = new EngramCoordinator(deps);
  activeCoordinator = coordinator;
  try {
    await coordinator.start();
    return coordinator;
  } catch (error) {
    activeCoordinator = null;
    await coordinator.stop();
    throw error;
  }
}

export function getEngramCoordinator(): EngramCoordinator {
  if (!activeCoordinator) {
    throw new Error("engram_coordinator_not_started");
  }
  return activeCoordinator;
}

export function recheckEngramModelAdmission(options: { refreshUsage?: boolean } = {}): void {
  activeCoordinator?.recheckModelAdmission(options);
}

export async function stopEngramCoordinator(): Promise<void> {
  const coordinator = activeCoordinator;
  activeCoordinator = null;
  await coordinator?.stop();
}
