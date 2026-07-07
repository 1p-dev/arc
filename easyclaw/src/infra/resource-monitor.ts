import * as os from "node:os";
import * as path from "node:path";
import type { OpenClawConfig } from "../config/config.js";
import { loadConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getActiveTaskCount, getTotalQueueSize } from "../process/command-queue.js";
import { writeJsonAtomic } from "./json-files.js";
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
  const sampleSeconds =
    typeof raw.sampleSeconds === "number" && Number.isFinite(raw.sampleSeconds)
      ? Math.min(Math.max(Math.floor(raw.sampleSeconds), 2), 300)
      : 10;
  return {
    enabled: raw.enabled !== false,
    sampleSeconds,
    thresholds: { ...DEFAULT_PRESSURE_THRESHOLDS, ...thresholds },
    retention: { ...DEFAULT_RESOURCE_RETENTION, ...retention },
  };
}

// ── Module-level snapshot (sentry-wake pattern) ─────────────────────────────
// RPC handlers and the resource_status agent tool read the latest snapshot
// through this getter instead of holding a reference to the runner.

let lastSnapshot: ResourceSnapshot | null = null;

export function getResourceMonitorSnapshot(): ResourceSnapshot | null {
  return lastSnapshot;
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
  lastSnapshot = null;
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
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let consecutiveFailures = 0;
  let lastCpu: { atMs: number; usageUsec: number; throttledUsec: number } | null = null;
  let lastMaintainMs = 0;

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
      lastSnapshot = snapshot;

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

  const schedule = () => {
    if (stopped || !resolved.enabled) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      void tick().finally(schedule);
    }, resolved.sampleSeconds * 1000);
    timer.unref?.();
  };

  const stop = () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  if (resolved.enabled) {
    recordResourceEvent("boot", { cgroupMode: reader.cgroupMode });
    // First sample immediately so the UI and tools have data at boot.
    void tick().finally(schedule);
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
      resolved = next;
      if (thresholdsChanged) {
        // A fresh tracker re-derives the state on the next sample; escalation
        // is immediate, so at most one interval of stale state.
        tracker = new PressureTracker(next.thresholds);
      }
      if (!next.enabled && timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (next.enabled && !wasEnabled && !stopped) {
        void tick().finally(schedule);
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
