import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getEasyDb } from "../easy-db/database.js";
import type { GatewayBroadcastFn } from "../gateway/server-broadcast.js";
import { getResourceGovernorStatus, type GovernorStatus } from "../infra/resource-governor.js";
import { getDiskSafeguardStatus } from "../infra/resource-monitor.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { withTimeout } from "../node-host/with-timeout.js";
import type {
  EngramCallerContext,
  EngramCoreBridge,
  EngramMemorySettingsPatch,
  EngramRuntimeAdapter,
  EngramSleepCheckpointInput,
  EngramSleepCheckpointResult,
  EngramSleepCompletionInput,
  EngramSleepCompletionResult,
  EngramSleepTriggerResult,
} from "../plugin-sdk/engram.js";
import { getEngramRuntimeAdapter, registerEngramCoreBridge } from "./adapter-registry.js";
import { createEngramHealthAdmission, createEngramLaunchAdmission } from "./admission.js";
import { getEngramCapacityDecision, type EngramCapacityDecision } from "./capacity.js";
import { evaluateAutomaticEngramCandidate, verifiedEngramProgress } from "./policy.js";
import {
  cancelActiveEngram,
  cancelQueuedEngramById,
  claimNextEngram,
  countActiveEngrams,
  discoverEngramMemorySettings,
  enqueueEngram,
  finishEngramRun,
  getActiveEngramBySession,
  getEngramCoordinatorSettings,
  getEngramMemorySettings,
  importLegacyEngramSettings,
  listActiveEngramQueueItems,
  listEngramMemorySettingsForSlugs,
  listEngramMemorySettings,
  listEngramQueue,
  listEngramQueueForSlugs,
  listEngramRuns,
  listEngramHealthChecksDue,
  listEngramMissedHealthChecks,
  markEngramHealthCheckSent,
  markEngramRunning,
  prepareEngramLaunch,
  recordEngramCheckpoint,
  recordEngramFailureEpisode,
  recordEngramProbationarySuccess,
  recordEngramSuspiciousFailure,
  recoverExpiredEngramLaunches,
  recoverEngramLeases,
  clearEngramCircuitCooldown,
  reenableEngramCircuit,
  syncEngramMemoryInventory,
  updateEngramCoordinatorSettings,
  updateEngramMemorySettings,
} from "./store.js";
import type {
  EngramCoordinatorSettings,
  EngramCoordinatorSnapshot,
  EngramDispatchPause,
  EngramMemoryCoordinatorState,
  EngramMemorySettings,
  EngramPage,
  EngramQueueItem,
  EngramRun,
} from "./types.js";

const log = createSubsystemLogger("engram-coordinator");
const ENGRAM_AGENT_ID = "engram";
const COORDINATOR_TICK_MS = 5_000;
const LAUNCH_LEASE_MS = 5 * 60_000;
const RUN_WATCH_POLL_MS = 30_000;
const CAPACITY_CACHE_MS = 30_000;
const HEALTH_CHECK_INJECTION_TIMEOUT_MS = 30_000;

type Timer = ReturnType<typeof setInterval>;

export type EngramCoordinatorDependencies = {
  db?: DatabaseSync;
  now?: () => number;
  getRuntimeAdapter?: () => EngramRuntimeAdapter;
  getCapacityDecision?: (reservePercent: number) => Promise<EngramCapacityDecision>;
  getGovernorStatus?: () => GovernorStatus;
  isDiskSafeguardActive?: () => boolean;
  broadcast?: GatewayBroadcastFn;
  abortAllEngramSessions?: (
    reason: string,
    sessionKeys?: ReadonlySet<string>,
  ) => void | Promise<void>;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
};

function asError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parsedTime(value: string | null): number | null {
  if (!value) return null;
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
  private readonly governorStatus: () => GovernorStatus;
  private readonly diskSafeguardActive: () => boolean;
  private readonly broadcast?: GatewayBroadcastFn;
  private readonly abortAllEngramSessions: (
    reason: string,
    sessionKeys?: ReadonlySet<string>,
  ) => void | Promise<void>;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;

  private tickTimer: Timer | null = null;
  private healthTimer: Timer | null = null;
  private unregisterCoreBridge: (() => void) | null = null;
  private started = false;
  private ticking = false;
  private kickPending = false;
  private healthTicking = false;
  private healthKickPending = false;
  private failureEpisode: Promise<EngramCoordinatorSettings> | null = null;
  private healthFailClosedReason: string | null = null;
  private controlGeneration = 0;
  private controlCancellationReason: string | null = null;
  private readonly runWatchers = new Map<string, Promise<void>>();
  private lastScanAt: number | null = null;
  private nextScanAt: number | null = null;
  private cachedCapacity: { at: number; value: EngramCapacityDecision } | null = null;
  private lastPause: EngramDispatchPause = unavailablePause("Engram coordinator is starting.");
  private updateBroadcastPending = false;
  private lastBroadcastFingerprint: string | null = null;

  constructor(deps: EngramCoordinatorDependencies = {}) {
    this.db = deps.db ?? getEasyDb();
    this.now = deps.now ?? Date.now;
    this.runtimeAdapter = deps.getRuntimeAdapter ?? getEngramRuntimeAdapter;
    this.capacityDecision = deps.getCapacityDecision ?? getEngramCapacityDecision;
    this.governorStatus = deps.getGovernorStatus ?? getResourceGovernorStatus;
    this.diskSafeguardActive =
      deps.isDiskSafeguardActive ?? (() => getDiskSafeguardStatus().active);
    this.broadcast = deps.broadcast;
    this.abortAllEngramSessions = deps.abortAllEngramSessions ?? (() => {});
    this.setIntervalFn = deps.setInterval ?? setInterval;
    this.clearIntervalFn = deps.clearInterval ?? clearInterval;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.unregisterCoreBridge = registerEngramCoreBridge(this.buildCoreBridge());
    this.started = true;

    const recovery = recoverEngramLeases(this.ownerId, this.now(), this.db);
    if (recovery.failureEvents.length > 0) {
      const first = recovery.failureEvents[0]!;
      const reason =
        recovery.failureEvents.length === 1
          ? first.reason
          : `${recovery.failureEvents.length} Engram runs were interrupted by gateway recovery.`;
      await Promise.resolve()
        .then(() => this.abortAllEngramSessions(reason))
        .catch((error) => {
          log.warn(`failed to abort recovered Engram sessions: ${asError(error)}`);
        });
      await this.notifyFault(first.slug, reason, getEngramCoordinatorSettings(this.db));
    }

    this.tickTimer = this.setIntervalFn(() => this.kick(), COORDINATOR_TICK_MS);
    this.tickTimer.unref?.();
    this.healthTimer = this.setIntervalFn(() => this.kickHealth(), COORDINATOR_TICK_MS);
    this.healthTimer.unref?.();
    this.kick();
    this.kickHealth();
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.invalidateActiveLaunches("Gateway is stopping; Engram run cancelled.");
    if (this.tickTimer) {
      this.clearIntervalFn(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.healthTimer) {
      this.clearIntervalFn(this.healthTimer);
      this.healthTimer = null;
    }
    this.unregisterCoreBridge?.();
    this.unregisterCoreBridge = null;

    const active = this.activeQueueItems();
    if (active.length > 0) {
      try {
        await this.abortAllEngramSessions("Gateway is stopping; Engram run cancelled.");
      } catch (error) {
        log.warn(`failed to abort Engram sessions during shutdown: ${asError(error)}`);
      }
      for (const item of active) {
        try {
          cancelActiveEngram(item.id, "Gateway stopped while Engram was running.", this.db);
        } catch (error) {
          log.warn(`failed to settle Engram ${item.id} during shutdown: ${asError(error)}`);
        }
      }
    }
  }

  kick(): void {
    if (!this.started) return;
    if (this.ticking) {
      this.kickPending = true;
      return;
    }
    this.ticking = true;
    void this.tick()
      .catch((error) => log.warn(`coordinator tick failed: ${asError(error)}`))
      .finally(() => {
        this.ticking = false;
        if (this.kickPending) {
          this.kickPending = false;
          queueMicrotask(() => this.kick());
        }
      });
  }

  private async tick(): Promise<void> {
    if (!this.started) return;
    const now = this.now();
    if (this.nextScanAt === null || now >= this.nextScanAt) {
      await this.scanAndQueue(now);
    }
    await this.dispatchAvailable();
    this.emitUpdate();
  }

  private kickHealth(): void {
    if (!this.started || this.healthFailClosedReason) return;
    if (this.healthTicking) {
      this.healthKickPending = true;
      return;
    }
    this.healthTicking = true;
    void this.healthTick()
      .catch((error) => this.failClosedHealthSupervisor(error))
      .catch((error) => log.warn(`coordinator health fail-safe failed: ${asError(error)}`))
      .finally(() => {
        this.healthTicking = false;
        if (this.healthKickPending) {
          this.healthKickPending = false;
          queueMicrotask(() => this.kickHealth());
        }
      });
  }

  private async healthTick(): Promise<void> {
    if (!this.started || this.healthFailClosedReason) return;
    if (this.failureEpisode) {
      await this.failureEpisode;
      return;
    }
    const now = this.now();
    const recovery = recoverExpiredEngramLaunches(now, this.db);
    if (recovery.failureEvents.length > 0) {
      const first = recovery.failureEvents[0]!;
      const reason =
        recovery.failureEvents.length === 1
          ? first.reason
          : `${recovery.failureEvents.length} prepared Engram launches expired before ownership was confirmed.`;
      await this.failRecoveredLaunch(first.slug, reason);
      return;
    }
    if (recovery.requeuedQueueIds.length > 0) {
      this.invalidateActiveLaunches("Engram launch lease expired before the session was prepared.");
    }
    await this.superviseHealth(now);
    this.emitUpdate();
  }

  private async scanAndQueue(now: number): Promise<void> {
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

    const spaces = await adapter.listMemorySpaces();
    importLegacyEngramSettings(spaces, this.db);
    await this.cancelRemovedMemorySpaces(spaces);
    syncEngramMemoryInventory(spaces, this.db);
    for (const memory of listEngramMemorySettings(this.db)) {
      try {
        const pending = await adapter.inspectPending(memory.slug);
        const candidate = evaluateAutomaticEngramCandidate({
          memory,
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
        log.warn(`pending-work scan failed for ${memory.slug}: ${asError(error)}`);
      }
    }
  }

  private async cancelRemovedMemorySpaces(spaces: readonly { slug: string }[]): Promise<void> {
    const registered = new Set(spaces.map((space) => space.slug.trim()).filter(Boolean));
    const removed = new Set(
      listEngramMemorySettings(this.db)
        .map((memory) => memory.slug)
        .filter((slug) => !registered.has(slug)),
    );
    if (removed.size === 0) return;

    const active = this.activeQueueItems().filter((item) => removed.has(item.slug));
    if (active.length === 0) return;
    const reason = "The target Memory Space is no longer registered; its Engram run was cancelled.";
    const sessionKeys = new Set(
      active.flatMap((item) => (item.sessionKey ? [item.sessionKey] : [])),
    );
    if (sessionKeys.size > 0) {
      try {
        await this.abortAllEngramSessions(reason, sessionKeys);
      } catch (error) {
        log.warn(`failed to abort removed Memory Space sessions: ${asError(error)}`);
      }
    }
    for (const item of active) {
      try {
        cancelActiveEngram(item.id, reason, this.db);
      } catch (error) {
        log.warn(`failed to settle removed Memory Space run ${item.id}: ${asError(error)}`);
      }
    }
  }

  private async superviseHealth(now: number): Promise<void> {
    if (this.failureEpisode) {
      await this.failureEpisode;
      return;
    }
    const missed = listEngramMissedHealthChecks(now, 1, this.db)[0];
    if (missed) {
      await this.failSuspicious(
        missed,
        "Engram did not acknowledge the gateway health check within the reply window.",
        "timed_out",
      );
      return;
    }

    let adapter: EngramRuntimeAdapter;
    try {
      adapter = this.runtimeAdapter();
    } catch {
      return;
    }
    for (const due of listEngramHealthChecksDue(now, 100, this.db)) {
      if (this.failureEpisode) return;
      let marked: EngramQueueItem;
      try {
        marked = markEngramHealthCheckSent(
          { queueId: due.id, leaseOwner: this.ownerId, now },
          this.db,
        );
        const idempotencyKey = `engram-health:${marked.id}:${marked.healthCheckDeadline}`;
        await withTimeout(
          () =>
            adapter.injectHealthCheck({
              sessionKey: marked.sessionKey!,
              idempotencyKey,
              message:
                "Gateway health check: confirm this Engram pass is healthy, or report the blocking error.",
              admission: createEngramHealthAdmission(
                {
                  queueId: marked.id,
                  sessionKey: marked.sessionKey!,
                  leaseOwner: this.ownerId,
                  healthCheckDeadline: marked.healthCheckDeadline!,
                  idempotencyKey,
                  now: this.now,
                },
                this.db,
              ),
            }),
          HEALTH_CHECK_INJECTION_TIMEOUT_MS,
          "Engram health-check injection",
        );
      } catch (error) {
        const stillActive = due.sessionKey
          ? getActiveEngramBySession(due.sessionKey, this.db)
          : null;
        if (!stillActive || stillActive.id !== due.id) {
          continue;
        }
        await this.failSuspicious(
          stillActive,
          `Engram health-check injection failed: ${asError(error)}`,
          "failed",
        );
        return;
      }
    }
  }

  private async dispatchAvailable(): Promise<void> {
    if (!this.started || this.failureEpisode || this.healthFailClosedReason) return;
    const { pause, maxConcurrent } = await this.resolveDispatchState();
    this.lastPause = pause;
    if (pause.paused || !this.started || this.failureEpisode || this.healthFailClosedReason) return;

    while (this.started && !this.failureEpisode && !this.healthFailClosedReason) {
      const claimed = claimNextEngram(
        maxConcurrent,
        this.ownerId,
        LAUNCH_LEASE_MS,
        this.now(),
        this.db,
      );
      if (!claimed) return;
      await this.launchClaim(claimed);
      if (this.failureEpisode || this.healthFailClosedReason) return;
    }
  }

  private invalidateActiveLaunches(reason: string): void {
    this.controlGeneration += 1;
    this.controlCancellationReason = reason;
  }

  private launchCancellationReason(generation: number, slug: string): string | null {
    if (generation !== this.controlGeneration) {
      return this.controlCancellationReason ?? "Engram launch was cancelled by the coordinator.";
    }
    if (!this.started) return "Engram coordinator stopped before launch completed.";
    if (this.failureEpisode) return "Engram launch was cancelled by the global safety response.";
    const settings = getEngramCoordinatorSettings(this.db);
    if (!settings.enabled || settings.circuitDisabledAt !== null) {
      return "Engram was switched off before launch completed.";
    }
    const memory = getEngramMemorySettings(slug, this.db);
    if (!memory) return "The target Memory Space was removed before launch completed.";
    if (!memory.sleepEnabled) return "Sleep was switched off for this Memory Space.";
    return null;
  }

  private async cancelClaimWithoutFailure(
    claimed: EngramQueueItem,
    reason: string,
    sessionMayExist: boolean,
  ): Promise<void> {
    if (sessionMayExist) {
      try {
        await this.abortAllEngramSessions(
          reason,
          new Set([`agent:${ENGRAM_AGENT_ID}:sleep:${claimed.slug}:${claimed.id}`]),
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
      const pending = await adapter.inspectPending(claimed.slug);
      let cancellation = this.launchCancellationReason(generation, claimed.slug);
      if (cancellation) {
        await this.cancelClaimWithoutFailure(claimed, cancellation, sessionMayExist);
        return;
      }
      if (!pending.hasWork) {
        cancelActiveEngram(claimed.id, "No pending work remained at launch time.", this.db);
        return;
      }
      const sessionKey = `agent:${ENGRAM_AGENT_ID}:sleep:${claimed.slug}:${claimed.id}`;
      const launchLeaseExpiresAt = this.now() + LAUNCH_LEASE_MS;
      prepareEngramLaunch(
        {
          queueId: claimed.id,
          sessionKey,
          pendingSnapshot: pending.pendingKeys,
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
      const launched = await adapter.launch({
        slug: claimed.slug,
        sessionKey,
        triggerKind: claimed.triggerKind,
        reason: claimed.reason,
        pending,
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

  private watchRun(
    queueId: string,
    sessionKey: string,
    agentRunId: string,
    adapter: EngramRuntimeAdapter,
  ): void {
    if (this.runWatchers.has(queueId)) return;
    const watcher = (async () => {
      while (this.started) {
        let result: Awaited<ReturnType<EngramRuntimeAdapter["waitForRun"]>>;
        try {
          result = await adapter.waitForRun(agentRunId, RUN_WATCH_POLL_MS);
        } catch (error) {
          result = { status: "error", error: asError(error) };
        }
        if (result.status === "timeout") continue;
        const active = getActiveEngramBySession(sessionKey, this.db);
        if (!active || active.id !== queueId || active.agentRunId !== agentRunId) return;
        const detail = result.error ? `: ${result.error}` : "";
        await this.failSuspicious(
          active,
          `Engram session ended without verified completion${detail}`,
          "failed",
        );
        return;
      }
    })().finally(() => this.runWatchers.delete(queueId));
    this.runWatchers.set(queueId, watcher);
  }

  private async resolveDispatchState(): Promise<{
    pause: EngramDispatchPause;
    maxConcurrent: number;
  }> {
    if (this.healthFailClosedReason) {
      return {
        pause: unavailablePause(this.healthFailClosedReason),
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
      if (!this.cachedCapacity || now - this.cachedCapacity.at >= CAPACITY_CACHE_MS) {
        this.cachedCapacity = {
          at: now,
          value: await this.capacityDecision(settings.capacityReservePercent),
        };
      }
      if (this.cachedCapacity.value.paused) {
        return {
          pause: {
            paused: true,
            code: "low_capacity",
            reason: this.cachedCapacity.value.reason,
          },
          maxConcurrent: 1,
        };
      }
    }

    const probationary = settings.probationAfterAt !== null;
    const conserve =
      settings.pauseOnResourcePressure && governorEnforced && governor.posture === "conserve";
    return {
      pause: { paused: false, code: null, reason: null },
      maxConcurrent: probationary || conserve ? 1 : settings.maxConcurrent,
    };
  }

  private activeQueueItems(): EngramQueueItem[] {
    return listActiveEngramQueueItems(this.db);
  }

  private async failClosedHealthSupervisor(error: unknown): Promise<void> {
    if (this.healthFailClosedReason) return;
    const reason = `Engram health supervisor failed and was stopped: ${asError(error)}`;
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
    const trigger = active[0];
    if (trigger) {
      try {
        settings = await this.failSuspicious(trigger, reason, "failed");
        failureEpisodeNotified = true;
      } catch (persistenceError) {
        log.warn(
          `failed to persist the Engram health failure episode: ${asError(persistenceError)}`,
        );
        try {
          settings = recordEngramSuspiciousFailure({ reason, now: this.now() }, this.db).settings;
        } catch (circuitError) {
          log.warn(`failed to persist the Engram health safety cooldown: ${asError(circuitError)}`);
        }
      }
    } else {
      try {
        settings = recordEngramSuspiciousFailure({ reason, now: this.now() }, this.db).settings;
      } catch (circuitError) {
        log.warn(`failed to persist the Engram health safety cooldown: ${asError(circuitError)}`);
      }
      await Promise.resolve()
        .then(() => this.abortAllEngramSessions(reason))
        .catch((abortError) => {
          log.warn(
            `failed to abort Engram sessions after health supervisor failure: ${asError(abortError)}`,
          );
        });
    }

    if (settings && !failureEpisodeNotified) {
      await this.notifyFault(trigger?.slug ?? "engram", reason, settings);
    }
    this.emitUpdate();
  }

  private async failSuspicious(
    trigger: EngramQueueItem,
    reason: string,
    status: "failed" | "timed_out",
  ): Promise<EngramCoordinatorSettings> {
    if (this.failureEpisode) return await this.failureEpisode;
    this.invalidateActiveLaunches(reason);
    this.failureEpisode = this.applyFailureEpisode(trigger, reason, status);
    try {
      return await this.failureEpisode;
    } finally {
      this.failureEpisode = null;
      this.kick();
    }
  }

  private async failRecoveredLaunch(
    slug: string,
    reason: string,
  ): Promise<EngramCoordinatorSettings> {
    if (this.failureEpisode) return await this.failureEpisode;
    this.invalidateActiveLaunches(reason);
    this.failureEpisode = this.applyRecoveredLaunchFailure(slug, reason);
    try {
      return await this.failureEpisode;
    } finally {
      this.failureEpisode = null;
      this.kick();
    }
  }

  private async applyRecoveredLaunchFailure(
    slug: string,
    reason: string,
  ): Promise<EngramCoordinatorSettings> {
    const settings = getEngramCoordinatorSettings(this.db);
    await Promise.resolve()
      .then(() => this.abortAllEngramSessions(reason))
      .catch((error) => {
        log.warn(`failed to abort active Engram sessions: ${asError(error)}`);
      });
    await this.notifyFault(slug, reason, settings);
    this.emitUpdate();
    return settings;
  }

  private async applyFailureEpisode(
    trigger: EngramQueueItem,
    reason: string,
    status: "failed" | "timed_out",
  ): Promise<EngramCoordinatorSettings> {
    let transition: ReturnType<typeof recordEngramFailureEpisode>;
    try {
      transition = recordEngramFailureEpisode(
        { triggerQueueId: trigger.id, reason, status, now: this.now() },
        this.db,
      );
    } finally {
      await Promise.resolve()
        .then(() => this.abortAllEngramSessions(reason))
        .catch((error) => {
          log.warn(`failed to abort active Engram sessions: ${asError(error)}`);
        });
    }
    await this.notifyFault(trigger.slug, reason, transition.settings);
    this.emitUpdate();
    return transition.settings;
  }

  private async notifyFault(
    slug: string,
    reason: string,
    settings: EngramCoordinatorSettings,
  ): Promise<void> {
    try {
      await this.runtimeAdapter().notifyFault?.({
        slug,
        reason,
        cooldownUntil: settings.cooldownUntil,
        consecutiveFailures: settings.consecutiveFailures,
        globallyDisabled: settings.circuitDisabledAt !== null,
      });
    } catch (error) {
      log.warn(`Engram operator notification failed: ${asError(error)}`);
    }
  }

  private buildCoreBridge(): EngramCoreBridge {
    return {
      getActiveTarget: (caller) => this.getActiveTarget(caller),
      completeSleep: (input) => this.completeSleep(input),
      checkpointEngramSleep: (input) => this.checkpointSleep(input),
      triggerEngramSleep: ({ slug }) => this.trigger(slug),
      getEngramMemoryStates: (slugs) => this.getMemoryStates(slugs),
      getEngramMemorySettings: (slug) => getEngramMemorySettings(slug, this.db),
      updateEngramMemorySettings: (slug, patch) => this.updateMemorySettings(slug, patch),
      getEngramCoordinatorStatus: (input) => this.snapshot(input),
    };
  }

  getActiveTarget(caller: EngramCallerContext) {
    if (caller.agentId !== ENGRAM_AGENT_ID || !caller.sessionKey) return null;
    const active = getActiveEngramBySession(caller.sessionKey, this.db);
    return active ? { slug: active.slug, sessionKey: caller.sessionKey } : null;
  }

  async checkpointSleep(input: EngramSleepCheckpointInput): Promise<EngramSleepCheckpointResult> {
    if (this.healthFailClosedReason) throw new Error("engram_health_supervisor_unavailable");
    const target = this.getActiveTarget(input.caller);
    if (!target) throw new Error("engram_active_target_not_found");
    const active = getActiveEngramBySession(target.sessionKey, this.db);
    if (!active) throw new Error("engram_active_target_not_found");
    const checkpoint = recordEngramCheckpoint(
      { queueId: active.id, leaseOwner: this.ownerId, now: this.now() },
      this.db,
    );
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
    if (!active || active.status !== "running") {
      return {
        slug: target.slug,
        status: "rejected",
        pendingBefore: active?.pendingSnapshot.length ?? 0,
        pendingAfter: null,
        message: "This Engram run is no longer active.",
      };
    }
    const pendingBefore = active.pendingSnapshot.length;
    if (input.error?.trim()) {
      const reason = input.error.trim();
      await this.failSuspicious(active, reason, "failed");
      return {
        slug: active.slug,
        status: "faulted",
        pendingBefore,
        pendingAfter: null,
        message: reason,
      };
    }

    let pending;
    try {
      pending = await this.runtimeAdapter().inspectPending(active.slug);
    } catch (error) {
      const reason = `Engram completion could not verify pending work: ${asError(error)}`;
      await this.failSuspicious(active, reason, "failed");
      return {
        slug: active.slug,
        status: "faulted",
        pendingBefore,
        pendingAfter: null,
        message: reason,
      };
    }
    const pendingAfter = pending.pendingKeys.length;
    if (!verifiedEngramProgress(active.pendingSnapshot, pending.pendingKeys)) {
      const reason = "Engram reported completion without a verified reduction in pending work.";
      await this.failSuspicious(active, reason, "failed");
      return {
        slug: active.slug,
        status: "faulted",
        pendingBefore,
        pendingAfter,
        message: reason,
      };
    }

    const status = pending.hasWork ? "partial" : "completed";
    const run = finishEngramRun(
      {
        runId: active.id,
        status,
        pendingAfter,
        summary: input.summary,
      },
      this.db,
    );
    recordEngramProbationarySuccess({ runStartedAt: run.startedAt, now: this.now() }, this.db);
    this.emitUpdate();
    this.kick();
    return {
      slug: active.slug,
      status,
      pendingBefore,
      pendingAfter,
      message:
        status === "completed"
          ? "Sleep pass completed and pending work was cleared."
          : "Sleep pass made verified progress; remaining work can be queued again.",
    };
  }

  async trigger(slug: string): Promise<EngramSleepTriggerResult> {
    const normalized = slug.trim();
    let memory = getEngramMemorySettings(normalized, this.db);
    const adapter = this.runtimeAdapter();
    if (!memory) {
      const spaces = await adapter.listMemorySpaces();
      importLegacyEngramSettings(spaces, this.db);
      syncEngramMemoryInventory(spaces, this.db);
      memory = getEngramMemorySettings(normalized, this.db);
    }
    if (!memory) throw new Error("engram_memory_space_not_found");
    if (!memory.sleepEnabled) throw new Error("engram_memory_space_sleep_disabled");
    const pending = await adapter.inspectPending(normalized);
    if (!pending.hasWork) throw new Error("engram_memory_space_has_no_pending_work");
    const settings = getEngramCoordinatorSettings(this.db);
    const lastStarted = parsedTime(memory.lastStartedAt);
    const now = this.now();
    const notBeforeAt = Math.max(
      now,
      lastStarted === null
        ? now
        : lastStarted + Math.max(60, settings.minStartIntervalMinutes) * 60_000,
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
    };
  }

  async getMemoryStates(slugs: readonly string[]): Promise<EngramMemoryCoordinatorState[]> {
    const normalized = [...new Set(slugs.map((slug) => slug.trim()).filter(Boolean))];
    if (normalized.length === 0) return [];
    if (normalized.length > 200) throw new Error("engram_slug_query_out_of_range");

    let settings = listEngramMemorySettingsForSlugs(normalized, this.db);
    const known = new Set(settings.map((memory) => memory.slug));
    const missing = normalized.filter((slug) => !known.has(slug));
    if (missing.length > 0) {
      const missingSet = new Set(missing);
      const spaces = await this.runtimeAdapter().listMemorySpaces();
      for (const space of spaces) {
        if (missingSet.has(space.slug.trim())) {
          discoverEngramMemorySettings(space, this.db);
        }
      }
      settings = listEngramMemorySettingsForSlugs(normalized, this.db);
    }

    const settingsBySlug = new Map(settings.map((memory) => [memory.slug, memory]));
    const queueBySlug = new Map(
      listEngramQueueForSlugs(normalized, this.db).map((queue) => [queue.slug, queue]),
    );
    return normalized.flatMap((slug) => {
      const memory = settingsBySlug.get(slug);
      if (!memory) return [];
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
        | "healthCheckIntervalMinutes"
        | "healthReplyMinutes"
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
      void Promise.resolve(this.abortAllEngramSessions(reason)).catch((error) => {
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
    this.cachedCapacity = null;
    this.nextScanAt = this.now();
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

  reenable(): EngramCoordinatorSettings {
    const settings = reenableEngramCircuit(this.now(), this.db);
    this.emitUpdate();
    this.kick();
    return settings;
  }

  updateMemorySettings(slug: string, patch: EngramMemorySettingsPatch): EngramMemorySettings {
    const settings = updateEngramMemorySettings(slug, patch, this.db);
    if (patch.sleepEnabled === false) {
      const reason = "Sleep was switched off for this Memory Space by an operator.";
      const items = listEngramQueueForSlugs([settings.slug], this.db);
      const sessionKeys = new Set(
        items.flatMap((item) =>
          item.status !== "queued" && item.sessionKey ? [item.sessionKey] : [],
        ),
      );
      if (sessionKeys.size > 0) {
        void Promise.resolve(this.abortAllEngramSessions(reason, sessionKeys)).catch((error) => {
          log.warn(`failed to abort disabled Memory Space sessions: ${asError(error)}`);
        });
      }
      for (const item of items) {
        try {
          if (item.status === "queued") {
            cancelQueuedEngramById(item.id, this.db);
          } else {
            cancelActiveEngram(item.id, reason, this.db);
          }
        } catch (error) {
          log.warn(
            `failed to cancel disabled Memory Space queue item ${item.id}: ${asError(error)}`,
          );
        }
      }
    }
    this.nextScanAt = this.now();
    this.emitUpdate();
    this.kick();
    return settings;
  }

  listQueue(params: { limit?: number; offset?: number } = {}): EngramPage<EngramQueueItem> {
    return listEngramQueue(params, this.db);
  }

  cancelQueueItem(id: string): boolean {
    const cancelled = cancelQueuedEngramById(id, this.db);
    if (cancelled) this.emitUpdate();
    return cancelled;
  }

  listRuns(params: { limit?: number; offset?: number; slug?: string } = {}): EngramPage<EngramRun> {
    return listEngramRuns(params, this.db);
  }

  async snapshot(
    params: { memoryLimit?: number; memoryOffset?: number } = {},
  ): Promise<EngramCoordinatorSnapshot> {
    const settings = getEngramCoordinatorSettings(this.db);
    const resolved = await this.resolveDispatchState();
    this.lastPause = resolved.pause;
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
      queueStatus: queueBySlug.get(memory.slug) ?? null,
    }));
    const activeCount = countActiveEngrams(this.db);
    const queueTotal = listEngramQueue({ limit: 1 }, this.db).total;
    return {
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
  }

  private emitUpdate(): void {
    if (!this.broadcast || this.updateBroadcastPending) return;
    this.updateBroadcastPending = true;
    void this.snapshot({ memoryLimit: 50 })
      .then((snapshot) => {
        const fingerprint = JSON.stringify(snapshot);
        if (fingerprint === this.lastBroadcastFingerprint) return;
        this.lastBroadcastFingerprint = fingerprint;
        this.broadcast?.("engram.coordinator.updated", snapshot, { dropIfSlow: true });
      })
      .catch((error) => log.warn(`Engram update broadcast failed: ${asError(error)}`))
      .finally(() => {
        this.updateBroadcastPending = false;
      });
  }
}

let activeCoordinator: EngramCoordinator | null = null;

export async function startEngramCoordinator(
  deps: EngramCoordinatorDependencies,
): Promise<EngramCoordinator> {
  if (activeCoordinator) await activeCoordinator.stop();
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
  if (!activeCoordinator) throw new Error("engram_coordinator_not_started");
  return activeCoordinator;
}

export async function stopEngramCoordinator(): Promise<void> {
  const coordinator = activeCoordinator;
  activeCoordinator = null;
  await coordinator?.stop();
}
