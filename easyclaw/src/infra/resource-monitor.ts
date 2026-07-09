import * as os from "node:os";
import * as path from "node:path";
import type { OpenClawConfig } from "../config/config.js";
import { loadConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getActiveTaskCount, getTotalQueueSize } from "../process/command-queue.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { writeJsonAtomic } from "./json-files.js";
import { ResourceAlertTracker, type AlertAction } from "./resource-alerts.js";
import { CgroupReader, type ContainerProcess } from "./resource-cgroup.js";
import {
  DEFAULT_PRESSURE_THRESHOLDS,
  PressureTracker,
  type PressureState,
  type PressureThresholds,
} from "./resource-pressure.js";
import {
  DEFAULT_RESOURCE_RETENTION,
  maintainResourceStore,
  pressureStateLevel,
  recordResourceEvent,
  recordResourceSample,
  type ResourceRetention,
} from "./resource-store.js";

const log = createSubsystemLogger("resource-monitor");

/**
 * The resource monitor (#138): samples the container's real envelope (cgroup
 * memory/CPU plus per-process RSS) on a fixed interval, tracks a pressure
 * state with hysteresis, persists history for the Manage -> System graphs,
 * and writes a snapshot marker for OOM forensics across restarts.
 *
 * FAIL-OPEN IS THE CONTRACT. A monitoring bug must degrade to "no
 * monitoring", never to "no platform": every tick is isolated, repeated
 * failures disable the sampler with one error log, and consumers must treat
 * a missing/stale snapshot as "unknown", not as any particular state.
 */

export interface ResourceSnapshot {
  v: 1;
  atMs: number;
  state: PressureState;
  sampleIntervalMs: number;
  cgroupMode: string;
  memory: {
    currentBytes: number;
    workingSetBytes: number;
    limitBytes: number | null;
    fraction: number | null;
  };
  cpu: {
    percent: number | null;
    throttledPercent: number | null;
    cpuLimit: number | null;
  };
  activity: {
    activeTasks: number;
    queuedTasks: number;
  };
  topProcesses: ContainerProcess[];
  projectedMsToLimit: number | null;
}

export interface ResolvedResourcesConfig {
  enabled: boolean;
  sampleSeconds: number;
  thresholds: PressureThresholds;
  retention: ResourceRetention;
  alerts: {
    enabled: boolean;
    openChatAtCritical: boolean;
    cooldownMs: number;
  };
}

export const PRESSURE_MARKER_FILENAME = "last-pressure.json";

/** Consecutive tick failures before the sampler disables itself. */
const MAX_CONSECUTIVE_FAILURES = 5;

const MAINTENANCE_INTERVAL_MS = 5 * 60 * 1000;

const TOP_PROCESS_COUNT = 8;

export function resolveResourcesConfig(cfg?: OpenClawConfig): ResolvedResourcesConfig {
  const raw = (cfg as { resources?: Record<string, unknown> } | undefined)?.resources ?? {};
  const thresholds = (raw.thresholds ?? {}) as Partial<PressureThresholds>;
  const retention = (raw.retention ?? {}) as Partial<ResourceRetention>;
  const alertsRaw = (raw.alerts ?? {}) as Record<string, unknown>;
  const sampleSeconds =
    typeof raw.sampleSeconds === "number" && Number.isFinite(raw.sampleSeconds)
      ? Math.min(Math.max(Math.floor(raw.sampleSeconds), 2), 300)
      : 10;
  const cooldownMinutes =
    typeof alertsRaw.episodeCooldownMinutes === "number" &&
    Number.isFinite(alertsRaw.episodeCooldownMinutes)
      ? Math.min(Math.max(Math.floor(alertsRaw.episodeCooldownMinutes), 0), 24 * 60)
      : 30;
  return {
    enabled: raw.enabled !== false,
    sampleSeconds,
    thresholds: { ...DEFAULT_PRESSURE_THRESHOLDS, ...thresholds },
    retention: { ...DEFAULT_RESOURCE_RETENTION, ...retention },
    alerts: {
      enabled: alertsRaw.enabled !== false,
      openChatAtCritical: alertsRaw.openChatAtCritical !== false,
      cooldownMs: cooldownMinutes * 60 * 1000,
    },
  };
}

// ── Shared module state ─────────────────────────────────────────────────────
// RPC handlers, the resource_status agent tool, the prompt builder and the
// plugin-sdk seam all read through these getters instead of holding a runner
// reference. Kept on globalThis (command-queue pattern) so every bundled
// entry/chunk -- including the plugin-sdk subpath entry -- shares one state.

/** A pressure alert the delivery layers (gateway notices, plugin) act on. */
export interface ResourcePressureAlertEvent {
  action: AlertAction;
  snapshot: ResourceSnapshot;
  /** Config echo so subscribers need no config read of their own. */
  openChatAtCritical: boolean;
}

type AlertSubscriber = (event: ResourcePressureAlertEvent) => void;

type PressureChangeSubscriber = (snapshot: ResourceSnapshot, previous: PressureState) => void;

const RESOURCE_MONITOR_STATE_KEY = Symbol.for("openclaw.resourceMonitorState");

const sharedState = resolveGlobalSingleton(RESOURCE_MONITOR_STATE_KEY, () => ({
  lastSnapshot: null as ResourceSnapshot | null,
  alertSubscribers: new Set<AlertSubscriber>(),
  pressureChangeSubscribers: new Set<PressureChangeSubscriber>(),
  alertingEnabled: true,
}));

export function getResourceMonitorSnapshot(): ResourceSnapshot | null {
  return sharedState.lastSnapshot;
}

/** Whether pressure alerting (notices, prompt section, open-chat) is on. */
export function isResourceAlertingEnabled(): boolean {
  return sharedState.alertingEnabled;
}

/**
 * Subscribe to pressure alert actions (already episode-deduped and
 * cooldown-gated by the monitor). Returns an unsubscribe function.
 * Subscriber errors are isolated; a throwing subscriber cannot break the
 * sampler or other subscribers.
 */
export function onResourcePressureAlert(cb: AlertSubscriber): () => void {
  sharedState.alertSubscribers.add(cb);
  return () => {
    sharedState.alertSubscribers.delete(cb);
  };
}

function emitResourcePressureAlert(event: ResourcePressureAlertEvent): void {
  for (const subscriber of sharedState.alertSubscribers) {
    try {
      subscriber(event);
    } catch (err) {
      log.warn(`resource alert subscriber failed: ${String(err)}`);
    }
  }
}

/**
 * Subscribe to raw pressure-state transitions (every change, un-deduped —
 * unlike the alert registry, which is episode-deduped and cooldown-gated for
 * human alerting). Mechanical consumers such as the load governor need every
 * edge. Returns an unsubscribe function; subscriber errors are isolated.
 */
export function onResourcePressureChange(cb: PressureChangeSubscriber): () => void {
  sharedState.pressureChangeSubscribers.add(cb);
  return () => {
    sharedState.pressureChangeSubscribers.delete(cb);
  };
}

function emitResourcePressureChange(snapshot: ResourceSnapshot, previous: PressureState): void {
  for (const subscriber of sharedState.pressureChangeSubscribers) {
    try {
      subscriber(snapshot, previous);
    } catch (err) {
      log.warn(`pressure change subscriber failed: ${String(err)}`);
    }
  }
}

/**
 * A snapshot older than three sample intervals means the sampler is wedged
 * or disabled; consumers must treat resources as unknown (fail open).
 */
export function isResourceSnapshotStale(
  snapshot: ResourceSnapshot | null,
  nowMs = Date.now(),
): boolean {
  if (!snapshot) {
    return true;
  }
  return nowMs - snapshot.atMs > Math.max(3 * snapshot.sampleIntervalMs, 30_000);
}

export function resetResourceMonitorForTests(): void {
  sharedState.lastSnapshot = null;
  sharedState.alertSubscribers.clear();
  sharedState.pressureChangeSubscribers.clear();
  sharedState.alertingEnabled = true;
}

/** Test hook: force a snapshot so prompt/tool surfaces can be exercised. */
export function setResourceMonitorSnapshotForTests(snapshot: ResourceSnapshot | null): void {
  sharedState.lastSnapshot = snapshot;
}

// ── The runner ──────────────────────────────────────────────────────────────

export type ResourceMonitor = {
  stop: () => void;
  updateConfig: (cfg: OpenClawConfig) => void;
};

export function startResourceMonitor(opts: {
  cfg?: OpenClawConfig;
  onPressureChange?: (snapshot: ResourceSnapshot, previous: PressureState) => void;
  /** Test hooks. */
  reader?: CgroupReader;
  markerPath?: string;
}): ResourceMonitor {
  let resolved = resolveResourcesConfig(opts.cfg ?? safeLoadConfig());
  let reader: CgroupReader;
  try {
    reader = opts.reader ?? new CgroupReader();
  } catch (err) {
    log.warn(`resource monitor disabled: cgroup reader failed: ${String(err)}`);
    return { stop: () => {}, updateConfig: () => {} };
  }
  let tracker = new PressureTracker(resolved.thresholds);
  let alertTracker = new ResourceAlertTracker({ cooldownMs: resolved.alerts.cooldownMs });
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let consecutiveFailures = 0;
  let lastCpu: { atMs: number; usageUsec: number; throttledUsec: number } | null = null;
  let lastMaintainMs = 0;
  sharedState.alertingEnabled = resolved.alerts.enabled;

  const markerPath =
    opts.markerPath ?? path.join(resolveStateDir(), "resource-monitor", PRESSURE_MARKER_FILENAME);

  const tick = async () => {
    try {
      const atMs = Date.now();
      const memory = reader.readMemory() ?? CgroupReader.devFallbackMemory();
      const cpuRaw = reader.readCpu();

      let cpuPercent: number | null = null;
      let throttledPercent: number | null = null;
      let cpuLimit: number | null = cpuRaw?.cpuLimit ?? null;
      if (cpuRaw) {
        if (lastCpu && atMs > lastCpu.atMs) {
          const wallUsec = (atMs - lastCpu.atMs) * 1000;
          const cpus = cpuRaw.cpuLimit ?? os.cpus().length ?? 1;
          cpuPercent = Math.max(
            0,
            Math.min(100, ((cpuRaw.usageUsec - lastCpu.usageUsec) / (wallUsec * cpus)) * 100),
          );
          throttledPercent = Math.max(
            0,
            Math.min(100, ((cpuRaw.throttledUsec - lastCpu.throttledUsec) / wallUsec) * 100),
          );
        }
        lastCpu = { atMs, usageUsec: cpuRaw.usageUsec, throttledUsec: cpuRaw.throttledUsec };
      }

      const update = tracker.update({
        atMs,
        usedBytes: memory.workingSetBytes,
        limitBytes: memory.limitBytes,
      });

      const snapshot: ResourceSnapshot = {
        v: 1,
        atMs,
        state: update.state,
        sampleIntervalMs: resolved.sampleSeconds * 1000,
        cgroupMode: reader.cgroupMode,
        memory: {
          currentBytes: memory.currentBytes,
          workingSetBytes: memory.workingSetBytes,
          limitBytes: memory.limitBytes,
          fraction: update.fraction,
        },
        cpu: { percent: cpuPercent, throttledPercent, cpuLimit },
        activity: {
          activeTasks: getActiveTaskCount(),
          queuedTasks: getTotalQueueSize(),
        },
        topProcesses: reader.listProcesses(TOP_PROCESS_COUNT),
        projectedMsToLimit: update.projectedMsToLimit,
      };
      sharedState.lastSnapshot = snapshot;

      recordResourceSample({
        atMs,
        memUsedBytes: memory.workingSetBytes,
        memPeakBytes: memory.workingSetBytes,
        memLimitBytes: memory.limitBytes,
        cpuPercent,
        cpuThrottledPercent: throttledPercent,
        activeTasks: snapshot.activity.activeTasks,
        queuedTasks: snapshot.activity.queuedTasks,
        processCount: snapshot.topProcesses.length,
        stateLevel: pressureStateLevel(update.state),
      });

      if (update.changed) {
        recordResourceEvent("pressure", {
          from: update.previous,
          to: update.state,
          fraction: update.fraction,
          slopeEscalated: update.slopeEscalated,
          topProcesses: snapshot.topProcesses.slice(0, 3),
        });
        log.info(
          `pressure ${update.previous} -> ${update.state}` +
            (update.fraction !== null ? ` (memory ${(update.fraction * 100).toFixed(1)}%)` : ""),
        );
        try {
          opts.onPressureChange?.(snapshot, update.previous);
        } catch (err) {
          log.warn(`pressure change handler failed: ${String(err)}`);
        }
        emitResourcePressureChange(snapshot, update.previous);
      }

      if (resolved.alerts.enabled) {
        for (const action of alertTracker.update(update.state, atMs)) {
          recordResourceEvent("alert", {
            kind: action.kind,
            level: action.level,
            tier: action.tier,
            episodeId: action.episodeId,
            persistedHigh: action.persistedHigh,
          });
          log.info(
            `pressure alert: ${action.kind} at ${action.level} (episode ${action.episodeId})`,
          );
          emitResourcePressureAlert({
            action,
            snapshot,
            openChatAtCritical: resolved.alerts.openChatAtCritical,
          });
        }
      }

      await writeJsonAtomic(markerPath, snapshot).catch((err: unknown) => {
        log.warn(`marker write failed: ${String(err)}`);
      });

      if (atMs - lastMaintainMs >= MAINTENANCE_INTERVAL_MS) {
        lastMaintainMs = atMs;
        maintainResourceStore({ nowMs: atMs, retention: resolved.retention });
      }

      consecutiveFailures = 0;
    } catch (err) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        log.error(
          `resource monitor disabled after ${consecutiveFailures} consecutive failures: ${String(err)}`,
        );
        recordResourceEvent("monitor-disabled", { error: String(err) });
        stop();
        return;
      }
      log.warn(
        `resource sample failed (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}): ${String(err)}`,
      );
    }
  };

  // Generation guard: a disable->enable flip while a tick is in flight must
  // not fork a second permanent timer chain -- the stale chain's schedule()
  // sees an old generation and dies out.
  let runGeneration = 0;

  const schedule = (generation: number) => {
    if (stopped || !resolved.enabled || generation !== runGeneration) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      void tick().finally(() => schedule(generation));
    }, resolved.sampleSeconds * 1000);
    timer.unref?.();
  };

  const startChain = () => {
    runGeneration += 1;
    const generation = runGeneration;
    void tick().finally(() => schedule(generation));
  };

  const stop = () => {
    stopped = true;
    runGeneration += 1;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  if (resolved.enabled) {
    recordResourceEvent("boot", { cgroupMode: reader.cgroupMode });
    // First sample immediately so the UI and tools have data at boot.
    startChain();
  } else {
    log.info("resource monitor disabled by config");
  }

  return {
    stop,
    updateConfig: (cfg: OpenClawConfig) => {
      const next = resolveResourcesConfig(cfg);
      const wasEnabled = resolved.enabled;
      const thresholdsChanged =
        JSON.stringify(next.thresholds) !== JSON.stringify(resolved.thresholds);
      const cooldownChanged = next.alerts.cooldownMs !== resolved.alerts.cooldownMs;
      resolved = next;
      sharedState.alertingEnabled = next.alerts.enabled;
      if (thresholdsChanged) {
        // A fresh tracker re-derives the state on the next sample; escalation
        // is immediate, so at most one interval of stale state.
        tracker = new PressureTracker(next.thresholds);
      }
      if (cooldownChanged) {
        // Episode/cooldown memory resets on a cooldown change; acceptable for
        // a rare operator edit.
        alertTracker = new ResourceAlertTracker({ cooldownMs: next.alerts.cooldownMs });
      }
      if (!next.enabled) {
        runGeneration += 1;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      }
      if (next.enabled && !wasEnabled && !stopped) {
        startChain();
      }
      // Interval changes take effect on the next schedule() naturally.
    },
  };
}

function safeLoadConfig(): OpenClawConfig | undefined {
  try {
    return loadConfig();
  } catch {
    return undefined;
  }
}
