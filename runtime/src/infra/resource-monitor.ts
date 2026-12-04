import * as os from "node:os";
import * as path from "node:path";
import * as v8 from "node:v8";
import type { PlayerOneConfig } from "../config/config.js";
import { loadConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getActiveTaskCount, getTotalQueuedTaskCount } from "../process/command-queue.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import type { RunRecord } from "../process/supervisor/types.js";
import { setTurnBackgroundHold } from "../process/turn-budget.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { writeJsonAtomic } from "./json-files.js";
import { runPeriodicTask } from "./periodic-tasks.js";
import { ResourceAlertTracker, type AlertAction } from "./resource-alerts.js";
import { CgroupReader, type ContainerProcess } from "./resource-cgroup.js";
import {
  applyCpuTestOverride,
  getCpuTestOverrideStatus,
  loadCpuTestOverrideSync,
  resetCpuTestOverrideForTests,
  type CpuTestOverrideStatus,
} from "./resource-cpu-test-override.js";
import { CpuPressureTracker, joinPressureStates, type CpuPressureState } from "./resource-cpu.js";
import {
  DISK_TEST_OVERRIDE_MOUNT_PATH,
  completeDiskTestOverrideRecovery,
  getDiskTestOverrideMount,
  getDiskTestOverrideStatus,
  loadDiskTestOverrideSync,
  resetDiskTestOverrideForTests,
  type DiskTestOverrideStatus,
} from "./resource-disk-test-override.js";
import {
  createDiskAttributionSampler,
  DEFAULT_DISK_THRESHOLDS,
  DiskPressureTracker,
  DiskSafeguardTracker,
  pruneNpxInstallTrees,
  resolveDefaultDiskTargets,
  runDiskSelfHelp,
  sampleDiskMounts,
  worstDiskFraction,
  type DiskAttributionSampler,
  type DiskSelfHelpResult,
  type DiskSafeguardStatus,
  type DiskSafeguardUpdate,
  type DiskSnapshot,
  type DiskUsageEntry,
  type measureDiskAttribution,
  type StatfsFn,
} from "./resource-disk.js";
import {
  describeMemoryCeiling,
  resolveMemoryCeilingFor,
  type MemoryCeiling,
  type MemoryCeilingBound,
} from "./resource-memory-ceiling.js";
import {
  DEFAULT_PRESSURE_THRESHOLDS,
  levelForFraction,
  PressureTracker,
  pressureLevelIndex,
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
import { withTimeout } from "./timeout.js";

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

export interface ResourceProcess extends ContainerProcess {
  owner?: {
    runId: string;
    sessionKey: string;
    command: string;
  };
}

export interface RecentPressurePeak {
  atMs: number;
  state: "high" | "critical";
  fraction: number | null;
}

/**
 * The runtime's own process memory, split the way attribution actually needs.
 * `topProcesses` already reports the runtime's RSS, but RSS alone cannot say
 * whether a step is live JS, off-heap buffers, or V8/allocator reservation, and
 * every consumer so far has had to guess. Two root causes were called wrong for
 * exactly that reason (the boot-RSS step blamed on providers-store structures,
 * then on the curated-models scrub; both were allocator high-water), which is
 * why the rule is never to attribute an RSS step without the heapUsed split.
 *
 * How to read it: heapUsed is live JS, so `heapUsed` near `rss` means real
 * retention and a heap snapshot will name the retainer. `heapUsed` far below
 * `rss` means the memory is native, buffers, code or reservation, and a JS
 * heap snapshot will not show it. `heapLimitBytes` is V8's ceiling for the old
 * space: RSS approaching it points at heap sizing rather than a leak.
 */
export interface GatewayMemory {
  rssBytes: number;
  heapTotalBytes: number;
  heapUsedBytes: number;
  externalBytes: number;
  arrayBuffersBytes: number;
  /** V8's old-space ceiling: `--max-old-space-size`, or the Node default. */
  heapLimitBytes: number;
  /**
   * Seconds since this process started. Boot allocates transiently and heavily,
   * so a reading taken minutes after a restart can look like a leak while being
   * high-water that settles: measured on a dev host at 1,710 MiB seventy-five
   * seconds in, against 946 MiB once settled.
   */
  uptimeSeconds: number;
}

/**
 * Cheap enough for every tick: `process.memoryUsage()` reads /proc/self/statm
 * on Linux and the V8 statistics call is in-process bookkeeping.
 */
export function readGatewayMemory(): GatewayMemory {
  const usage = process.memoryUsage();
  return {
    rssBytes: usage.rss,
    heapTotalBytes: usage.heapTotal,
    heapUsedBytes: usage.heapUsed,
    externalBytes: usage.external,
    arrayBuffersBytes: usage.arrayBuffers,
    heapLimitBytes: v8.getHeapStatistics().heap_size_limit,
    uptimeSeconds: Math.max(0, Math.round(process.uptime())),
  };
}

export interface ResourceSnapshot {
  v: 1;
  atMs: number;
  state: PressureState;
  sampleIntervalMs: number;
  /**
   * Actual gap since the previous tick, against the `sampleIntervalMs` this
   * sample was scheduled at (#570). Absent on the first tick of a run and on
   * markers written by older runtimes.
   *
   * The two together are the only way to tell a CALM system from a STARVED
   * sampler. The tick is a setTimeout rescheduled from `.finally()`, so it runs
   * on the loop it is measuring and the gap widens under exactly the GC thrash
   * of a runaway climb -- the sampler loses resolution in proportion to the
   * severity of the event it exists to catch. A low fraction with a 94s gap on
   * a 10s cadence is not a quiet system; it is a blind one.
   */
  observedIntervalMs?: number;
  /**
   * Present while the tracker is treating a starved sampler as pressure
   * (#575), so a reader of this marker can tell an `elevated` state that came
   * from bytes apart from one that came from the sampler not running. Absent
   * means not starved, and absent on older markers means unknown.
   */
  samplerStarved?: true;
  cgroupMode: string;
  memory: {
    currentBytes: number;
    workingSetBytes: number;
    limitBytes: number | null;
    fraction: number | null;
    /**
     * The effective ceiling `fraction` is measured against, and which input
     * decided it (#195 follow-up). Equal to `limitBytes` on every install
     * whose node can honour the limit; lower where it cannot, because a limit
     * the node cannot keep is a denominator no threshold is ever reached
     * against -- the tenant that was evicted read 0.40 doing exactly that.
     * Additive and optional: markers written by older runtimes lack them, and
     * absent means unknown.
     */
    ceilingBytes?: number | null;
    ceilingBoundBy?: MemoryCeilingBound;
    /** Node MemAvailable at the sample; null when /proc/meminfo is not the node's. */
    nodeAvailableBytes?: number | null;
    /**
     * The memory this cgroup is guaranteed, where the kernel publishes it.
     * Reported, never a divisor: the kubelet ranks eviction candidates by
     * usage above the request, so an operator needs to see the pair.
     */
    requestBytes?: number | null;
    /**
     * Anon/file breakdown (#185). Optional: markers written by older
     * runtimes lack them; absent means unknown.
     */
    anonBytes?: number | null;
    /** Reclaimable file cache; the honest counterweight to workingSetBytes. */
    fileBytes?: number | null;
    /** Reclaimable kernel slab (#99), likewise left out of workingSetBytes. */
    slabReclaimableBytes?: number | null;
    /**
     * The kernel's high-water mark and its own kill counter (#490). Carried on
     * the snapshot because the snapshot IS the marker: `writeMarker` persists
     * it every tick, so these are what the NEXT boot gets to read after a
     * container replacement, when the previous life's cgroup is gone.
     *
     * `currentBytes` cannot serve that purpose. It is the value at the last
     * completed tick, so a restart preceded by a spike between ticks is
     * indistinguishable from one preceded by nothing -- which is precisely
     * why two restarts on a customer instance could only be classified
     * "unknown". Optional, like the pair above: older markers lack them and
     * absent means unknown, never zero.
     */
    peakBytes?: number | null;
    oomKillCount?: number | null;
  };
  cpu: {
    percent: number | null;
    throttledPercent: number | null;
    cpuLimit: number | null;
    /**
     * CPU pressure state (#223), driven by sustained cgroup throttling.
     * Additive and optional: markers from older runtimes lack it; absent
     * means unknown. Joined with the memory state for governor posture;
     * `state` above stays memory-only (#185 honesty).
     */
    state?: CpuPressureState;
  };
  activity: {
    activeTasks: number;
    queuedTasks: number;
  };
  topProcesses: ResourceProcess[];
  /**
   * The sampling process's own heap breakdown. Additive and optional: markers
   * written by older runtimes lack it, and absent means unknown. The sampler
   * runs in the runtime, so in practice this is the runtime's own memory.
   */
  gateway?: GatewayMemory;
  /** Recent high-water evidence retained after the live state recovers. */
  recentPressurePeak?: RecentPressurePeak;
  projectedMsToLimit: number | null;
  /**
   * Disk-space section (#138 Phase 5). Additive and optional: older
   * consumers (UI mirrors, the plugin shim, the safe-mode marker reader)
   * ignore it; absent means disk is unknown, never "full".
   */
  disk?: DiskSnapshot;
  /** Hard final-capacity latch. Present while agent work is blocked. */
  diskSafeguard?: DiskSafeguardStatus;
  /** Active Development Testing injection, if any. */
  diskTestOverride?: DiskTestOverrideStatus;
  /** Active CPU Development Testing injection (#432), if any. */
  cpuTestOverride?: CpuTestOverrideStatus;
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
  disk: {
    enabled: boolean;
    /** Disk statfs cadence in normal operation (default every monitor tick). */
    sampleEveryTicks: number;
    thresholds: PressureThresholds;
    /** Extra mounts to watch; the state dir + workspace root are implicit. */
    paths: string[];
  };
}

export const PRESSURE_MARKER_FILENAME = "last-pressure.json";

/** Consecutive tick failures before the sampler disables itself. */
const MAX_CONSECUTIVE_FAILURES = 5;

const MAINTENANCE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * npx install trees are pruned on their own slow cadence as well as inside the
 * self-help pass (#415). Pressure-only would mean a tenant sits permanently at
 * 90% full holding gigabytes of superseded package trees nothing will ever ask
 * for again; a cache condemned by an age rule should not wait for an alert.
 */
const NPX_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

const TOP_PROCESS_COUNT = 8;
const RECENT_PEAK_RETENTION_MS = 10 * 60 * 1000;

export function updateRecentPressurePeak(params: {
  current: RecentPressurePeak | null;
  state: PressureState;
  fraction: number | null;
  atMs: number;
}): RecentPressurePeak | null {
  const { current, state, fraction, atMs } = params;
  if (state === "high" || state === "critical") {
    if (!current || pressureStateLevel(state) >= pressureStateLevel(current.state)) {
      return { atMs, state, fraction };
    }
    return { ...current, atMs };
  }
  return current && atMs - current.atMs <= RECENT_PEAK_RETENTION_MS ? current : null;
}

export function attributeProcessesToRuns(processes: ContainerProcess[], records: RunRecord[]): ResourceProcess[] {
  const activeRoots = new Map(
    records
      .filter((record) => record.pid && (record.state === "running" || record.state === "exiting"))
      .map((record) => [record.pid as number, record]),
  );
  if (activeRoots.size === 0) {
    return processes;
  }
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  return processes.map((entry) => {
    let cursor: ContainerProcess | undefined = entry;
    const seen = new Set<number>();
    while (cursor && !seen.has(cursor.pid)) {
      seen.add(cursor.pid);
      const owner = activeRoots.get(cursor.pid);
      if (owner) {
        return {
          ...entry,
          owner: {
            runId: owner.runId,
            sessionKey: owner.sessionId,
            command: (owner.commandLabel ?? "command").slice(0, 500),
          },
        };
      }
      cursor = cursor.ppid === null ? undefined : byPid.get(cursor.ppid);
    }
    return entry;
  });
}

/** At most one disk self-help pass per this window, even under sustained pressure. */
const DISK_SELF_HELP_MIN_INTERVAL_MS = 10 * 60 * 1000;

/** Attribution is a bounded directory walk: cache it, refresh on a TTL. */
const DISK_ATTRIBUTION_TTL_MS = 10 * 60 * 1000;
/** Healthy-disk refresh: the Resources page draws its storage breakdown from
 *  attribution at every state, so it is measured routinely — on a slow clock
 *  once a cycle completes, because the stateful sampler only re-reads folders
 *  whose mtime moved. */
const DISK_ATTRIBUTION_HEALTHY_TTL_MS = 2 * 60 * 60 * 1000;
/** Continuation cadence while an initial or large-tree cycle is resuming its
 *  saved cursor across bounded passes (until complete, then normal TTL applies). */
const DISK_ATTRIBUTION_RESUME_DELAY_MS = 60 * 1000;

/**
 * Whole-disk-sample deadline (statfs + self-help + re-measure + attribution).
 * A hung mount (uninterruptible statfs on a dead PVC) would otherwise stall
 * the tick chain forever and silently kill the MEMORY monitor with it.
 */
const DISK_SAMPLE_TIMEOUT_MS = 30_000;

/** Re-sample aggressively after the disk reaches critical capacity. */
const DISK_EMERGENCY_SAMPLE_INTERVAL_MS = 2_000;
/** A tick slower than its own cadence must not reschedule itself at zero. */
const MIN_SCHEDULE_DELAY_MS = 250;

export function resolveResourcesConfig(cfg?: PlayerOneConfig): ResolvedResourcesConfig {
  const raw = (cfg as { resources?: Record<string, unknown> } | undefined)?.resources ?? {};
  const thresholds = (raw.thresholds ?? {}) as Partial<PressureThresholds>;
  const retention = (raw.retention ?? {}) as Partial<ResourceRetention>;
  const alertsRaw = (raw.alerts ?? {}) as Record<string, unknown>;
  const sampleSeconds =
    typeof raw.sampleSeconds === "number" && Number.isFinite(raw.sampleSeconds)
      ? Math.min(Math.max(Math.floor(raw.sampleSeconds), 2), 300)
      : 10;
  const cooldownMinutes =
    typeof alertsRaw.episodeCooldownMinutes === "number" && Number.isFinite(alertsRaw.episodeCooldownMinutes)
      ? Math.min(Math.max(Math.floor(alertsRaw.episodeCooldownMinutes), 0), 24 * 60)
      : 30;
  const diskRaw = (raw.disk ?? {}) as Record<string, unknown>;
  const diskThresholds = (diskRaw.thresholds ?? {}) as Partial<PressureThresholds>;
  const sampleEveryTicks =
    typeof diskRaw.sampleEveryTicks === "number" && Number.isFinite(diskRaw.sampleEveryTicks)
      ? Math.min(Math.max(Math.floor(diskRaw.sampleEveryTicks), 1), 360)
      : 1;
  const diskPaths = Array.isArray(diskRaw.paths)
    ? diskRaw.paths
        .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        .map((p) => p.trim())
        .slice(0, 8)
    : [];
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
    disk: {
      enabled: diskRaw.enabled !== false,
      sampleEveryTicks,
      thresholds: { ...DEFAULT_DISK_THRESHOLDS, ...diskThresholds },
      paths: diskPaths,
    },
  };
}

function createDiskAlertTracker(cooldownMs: number): ResourceAlertTracker {
  return new ResourceAlertTracker({ cooldownMs, minimumLevel: "critical" });
}

// ── Shared module state ─────────────────────────────────────────────────────
// RPC handlers, the resource_status agent tool, the prompt builder and the
// plugin-sdk seam all read through these getters instead of holding a runner
// reference. Kept on globalThis (command-queue pattern) so every bundled
// entry/chunk -- including the plugin-sdk subpath entry -- shares one state.

/** A pressure alert the delivery layers (runtime notices, plugin) act on. */
export interface ResourcePressureAlertEvent {
  action: AlertAction;
  snapshot: ResourceSnapshot;
  /** Config echo so subscribers need no config read of their own. */
  openChatAtCritical: boolean;
}

type AlertSubscriber = (event: ResourcePressureAlertEvent) => void;

type PressureChangeSubscriber = (snapshot: ResourceSnapshot, previous: PressureState) => void;

/**
 * A disk-pressure alert (#138 Phase 5). Deliberately a SEPARATE registry from
 * the memory alerts: already-deployed plugins format every
 * ResourcePressureAlertEvent with memory wording, so disk events must ride an
 * export old plugins never import (they feature-detect its absence).
 */
export interface ResourceDiskAlertEvent {
  action: AlertAction;
  snapshot: ResourceSnapshot;
  /** Config echo so subscribers need no config read of their own. */
  openChatAtCritical: boolean;
}

type DiskAlertSubscriber = (event: ResourceDiskAlertEvent) => void;

export interface DiskSafeguardChangeEvent {
  transition: "entered" | "cleared";
  episodeId: string;
  status: DiskSafeguardStatus;
  previous: DiskSafeguardStatus;
}

type DiskSafeguardSubscriber = (event: DiskSafeguardChangeEvent) => void;

const RESOURCE_MONITOR_STATE_KEY = Symbol.for("player-one.resourceMonitorState");

const sharedState = resolveGlobalSingleton(RESOURCE_MONITOR_STATE_KEY, () => ({
  lastSnapshot: null as ResourceSnapshot | null,
  alertSubscribers: new Set<AlertSubscriber>(),
  pressureChangeSubscribers: new Set<PressureChangeSubscriber>(),
  diskAlertSubscribers: new Set<DiskAlertSubscriber>(),
  diskSafeguardSubscribers: new Set<DiskSafeguardSubscriber>(),
  diskSafeguard: new DiskSafeguardTracker().current,
  requestDiskRefresh: null as (() => Promise<DiskSnapshot | null>) | null,
  alertingEnabled: true,
}));

export function getResourceMonitorSnapshot(): ResourceSnapshot | null {
  return sharedState.lastSnapshot;
}

/** Whether pressure alerting (notices, prompt section, open-chat) is on. */
export function isResourceAlertingEnabled(): boolean {
  return sharedState.alertingEnabled;
}

export function getDiskSafeguardStatus(): DiskSafeguardStatus {
  const status = sharedState.diskSafeguard;
  return {
    ...status,
    triggerMounts: status.triggerMounts.map((mount) => ({ ...mount })),
  };
}

export function isDiskSafeguardActive(): boolean {
  return sharedState.diskSafeguard.active;
}

/**
 * Request one fresh disk sample. Concurrent callers share the same in-flight
 * sample; ordinary status reads should use the cached snapshot instead.
 */
export async function requestResourceDiskRefresh(): Promise<DiskSnapshot | null> {
  const refresh = sharedState.requestDiskRefresh;
  if (!refresh) {
    return sharedState.lastSnapshot?.disk ?? null;
  }
  return refresh();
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
 * Subscribe to disk-pressure alert actions (episode-deduped and
 * cooldown-gated by the monitor's disk alert tracker). Returns an
 * unsubscribe function; subscriber errors are isolated. NOT fired for
 * memory pressure — see ResourceDiskAlertEvent for why the registries
 * are separate.
 */
export function onResourceDiskAlert(cb: DiskAlertSubscriber): () => void {
  sharedState.diskAlertSubscribers.add(cb);
  return () => {
    sharedState.diskAlertSubscribers.delete(cb);
  };
}

export function onDiskSafeguardChange(cb: DiskSafeguardSubscriber): () => void {
  sharedState.diskSafeguardSubscribers.add(cb);
  return () => {
    sharedState.diskSafeguardSubscribers.delete(cb);
  };
}

function emitDiskSafeguardChange(event: DiskSafeguardChangeEvent): void {
  for (const subscriber of sharedState.diskSafeguardSubscribers) {
    try {
      subscriber(event);
    } catch (err) {
      log.warn(`disk safeguard subscriber failed: ${String(err)}`);
    }
  }
}

function emitResourceDiskAlert(event: ResourceDiskAlertEvent): void {
  for (const subscriber of sharedState.diskAlertSubscribers) {
    try {
      subscriber(event);
    } catch (err) {
      log.warn(`disk alert subscriber failed: ${String(err)}`);
    }
  }
}

/**
 * A snapshot older than three sample intervals means the sampler is wedged
 * or disabled; consumers must treat resources as unknown (fail open).
 */
export function isResourceSnapshotStale(snapshot: ResourceSnapshot | null, nowMs = Date.now()): boolean {
  if (!snapshot) {
    return true;
  }
  return nowMs - snapshot.atMs > Math.max(3 * snapshot.sampleIntervalMs, 30_000);
}

export function resetResourceMonitorForTests(): void {
  sharedState.lastSnapshot = null;
  sharedState.alertSubscribers.clear();
  sharedState.pressureChangeSubscribers.clear();
  sharedState.diskAlertSubscribers.clear();
  sharedState.diskSafeguardSubscribers.clear();
  sharedState.diskSafeguard = new DiskSafeguardTracker().current;
  sharedState.requestDiskRefresh = null;
  sharedState.alertingEnabled = true;
  resetDiskTestOverrideForTests();
  resetCpuTestOverrideForTests();
}

/** Test hook: force a snapshot so prompt/tool surfaces can be exercised. */
export function setResourceMonitorSnapshotForTests(snapshot: ResourceSnapshot | null): void {
  sharedState.lastSnapshot = snapshot;
}

/** Test hook: force the hard disk latch without starting a monitor. */
export function setDiskSafeguardStatusForTests(status: DiskSafeguardStatus): void {
  sharedState.diskSafeguard = {
    ...status,
    triggerMounts: status.triggerMounts.map((mount) => ({ ...mount })),
  };
}

// ── The runner ──────────────────────────────────────────────────────────────

export type ResourceMonitor = {
  stop: () => void;
  updateConfig: (cfg: PlayerOneConfig) => void;
};

export function startResourceMonitor(opts: {
  cfg?: PlayerOneConfig;
  onPressureChange?: (snapshot: ResourceSnapshot, previous: PressureState) => void;
  /** Fired on disk-state transitions (#138 Phase 5); NOT wired to the governor. */
  onDiskStateChange?: (snapshot: ResourceSnapshot, previousDisk: PressureState) => void;
  /** Fired synchronously after the hard disk latch commits. */
  onDiskSafeguardChange?: (event: DiskSafeguardChangeEvent) => void;
  /** Test hooks. */
  reader?: CgroupReader;
  markerPath?: string;
  statfs?: StatfsFn;
  diskTargets?: typeof resolveDefaultDiskTargets;
  diskSelfHelp?: typeof runDiskSelfHelp;
  npxPrune?: typeof pruneNpxInstallTrees;
  diskAttribution?: typeof measureDiskAttribution;
  /** Test hook for loading a persisted Development Testing override. */
  diskTestOverrideStateDir?: string;
}): ResourceMonitor {
  // Kept alongside `resolved` because the ceiling's floor uses the exec
  // budget's reserve policy, which lives in the raw config rather than in
  // resolveResourcesConfig's view of it.
  let cfgSnapshot: PlayerOneConfig | undefined = opts.cfg ?? safeLoadConfig();
  let resolved = resolveResourcesConfig(cfgSnapshot);
  let reader: CgroupReader;
  try {
    reader = opts.reader ?? new CgroupReader();
  } catch (err) {
    log.warn(`resource monitor disabled: cgroup reader failed: ${String(err)}`);
    return { stop: () => {}, updateConfig: () => {} };
  }
  let tracker = new PressureTracker(resolved.thresholds);
  const cpuTracker = new CpuPressureTracker();
  let alertTracker = new ResourceAlertTracker({ cooldownMs: resolved.alerts.cooldownMs });
  let diskTracker = new DiskPressureTracker(resolved.disk.thresholds);
  const diskSafeguardTracker = new DiskSafeguardTracker();
  let diskAlertTracker = createDiskAlertTracker(resolved.alerts.cooldownMs);
  let timer: NodeJS.Timeout | null = null;
  let rescheduleForUrgentDisk: (() => void) | null = null;
  let stopped = false;
  let consecutiveFailures = 0;
  let lastCpu: { atMs: number; usageUsec: number; throttledUsec: number } | null = null;
  let lastMaintainMs = 0;
  /** When the previous tick ran, so a sample can report the gap it actually
   * observed rather than the one it was scheduled at (#570). */
  let lastTickAtMs: number | null = null;
  /**
   * When the current tick STARTED, for the scheduler only (#575). Distinct from
   * `lastTickAtMs` on purpose: that one is stamped after a tick completes so a
   * thrown tick leaves a visible gap (#570); this one is stamped at entry so a
   * thrown tick still fires the next one on cadence. Conflating them would make
   * starvation either invisible or self-inflicted.
   */
  let tickStartedAtMs: number | null = null;
  let tickCount = 0;
  let lastDisk: DiskSnapshot | null = null;
  let recentPressurePeak: RecentPressurePeak | null = null;
  let lastSelfHelpMs = 0;
  let lastNpxPruneMs = 0;
  if (!process.env.VITEST || opts.diskTestOverrideStateDir) {
    loadDiskTestOverrideSync(opts.diskTestOverrideStateDir);
    // Same gate: a persisted CPU injection must be in effect before the first
    // sample, or the tracker spends a tick on real data the operator asked to
    // simulate away from.
    loadCpuTestOverrideSync(opts.diskTestOverrideStateDir);
  }
  sharedState.diskSafeguard = diskSafeguardTracker.current;
  sharedState.alertingEnabled = resolved.alerts.enabled;

  // Under vitest the implicit levers would touch real mounts and the real
  // cron/session stores; tests must inject explicitly (the sentinel-writer
  // contract from resource-safe-mode).
  const statfsFn = opts.statfs ?? (process.env.VITEST ? null : undefined);
  const selfHelpFn = opts.diskSelfHelp ?? (process.env.VITEST ? null : runDiskSelfHelp);
  const npxPruneFn = opts.npxPrune ?? (process.env.VITEST ? null : pruneNpxInstallTrees);
  const attributionSampler: DiskAttributionSampler | null =
    opts.diskAttribution === undefined && !process.env.VITEST ? createDiskAttributionSampler() : null;
  const attributionFn = opts.diskAttribution ?? (attributionSampler ? () => attributionSampler.sample() : null);

  const markerPath = opts.markerPath ?? path.join(resolveStateDir(), "resource-monitor", PRESSURE_MARKER_FILENAME);

  // The tick and the detached disk leg both write the marker; serialise them
  // so a disk-less tick write cannot land AFTER (and clobber) the disk leg's
  // enriched write for the same moment.
  let markerWriteChain: Promise<void> = Promise.resolve();
  const writeMarker = (snapshot: ResourceSnapshot): Promise<void> => {
    markerWriteChain = markerWriteChain.then(() =>
      writeJsonAtomic(markerPath, snapshot).catch((err: unknown) => {
        log.warn(`marker write failed: ${String(err)}`);
      }),
    );
    return markerWriteChain;
  };

  /**
   * One disk sample (#138 Phase 5): statfs the watched mounts, run the
   * self-help maintenance pass when the raw reading lands at high or
   * critical (space is reclaimed BEFORE anyone is alerted, then re-measured
   * so an alert only fires if pressure persists), refresh the cached
   * attribution on its TTL (faster under pressure), and only then commit the
   * disk state machine.
   *
   * Fully isolated fail-open: an error must never feed the shared tick
   * failure counter. Returns null when the sample errored, timed out, or
   * read nothing — unknown is not "ok": on a null return the state machine
   * and the disk alert tracker are NOT driven (no false recovery, no
   * episode decay while a mount is unreadable) and the cached disk section
   * is dropped from the snapshot rather than shown stale.
   *
   * The token invalidates a sample that outlived its timeout: a hung statfs
   * resolving minutes later must not commit state over a newer sample.
   */
  let diskSampleToken = 0;

  const commitDiskSafeguardSample = (
    mounts: ReadonlyArray<DiskSnapshot["mounts"][number]>,
    atMs: number,
  ): DiskSafeguardUpdate => {
    const previous = getDiskSafeguardStatus();
    const update = diskSafeguardTracker.update(mounts, atMs);
    sharedState.diskSafeguard = update.status;

    const currentSnapshot = sharedState.lastSnapshot;
    if (currentSnapshot) {
      if (update.status.active) {
        sharedState.lastSnapshot = { ...currentSnapshot, diskSafeguard: update.status };
      } else if (currentSnapshot.diskSafeguard) {
        const nextSnapshot = { ...currentSnapshot };
        delete nextSnapshot.diskSafeguard;
        sharedState.lastSnapshot = nextSnapshot;
      }
    }

    if (update.transition && update.episodeId) {
      if (update.transition === "cleared") {
        completeDiskTestOverrideRecovery();
      }
      recordResourceEvent("disk-safeguard", {
        transition: update.transition,
        episodeId: update.episodeId,
        triggerMounts: update.status.triggerMounts.map((mount) => ({
          label: mount.label,
          path: mount.path,
          totalBytes: mount.totalBytes,
          freeBytes: mount.freeBytes,
        })),
      });
      log.warn(
        update.transition === "entered"
          ? `disk safeguard entered (episode ${update.episodeId})`
          : `disk safeguard cleared (episode ${update.episodeId})`,
      );
      const event: DiskSafeguardChangeEvent = {
        transition: update.transition,
        episodeId: update.episodeId,
        status: update.status,
        previous,
      };
      try {
        opts.onDiskSafeguardChange?.(event);
      } catch (err) {
        log.warn(`disk safeguard change handler failed: ${String(err)}`);
      }
      emitDiskSafeguardChange(event);
    }
    return update;
  };

  const sampleDisk = async (atMs: number): Promise<{ changed: boolean; previous: PressureState } | null> => {
    if (statfsFn === null) {
      return null;
    }
    const token = ++diskSampleToken;
    try {
      const targets = (opts.diskTargets ?? resolveDefaultDiskTargets)(resolved.disk.paths);
      let mounts = await sampleDiskMounts(targets, statfsFn);
      const testMount = getDiskTestOverrideMount();
      if (testMount) {
        mounts = [...mounts, testMount];
      }
      if (token !== diskSampleToken) {
        return null;
      }
      if (mounts.length === 0) {
        // Every target unreadable: unknown, never "ok" — leave the state
        // machine and alert episode untouched, drop the stale section.
        lastDisk = null;
        commitDiskSafeguardSample([], atMs);
        return null;
      }
      let fraction = worstDiskFraction(mounts);

      // The hard latch commits before cleanup, attribution, or alert delivery:
      // none of those slower best-effort paths may delay stopping new writes.
      const safeguardUpdate = commitDiskSafeguardSample(mounts, atMs);
      if (safeguardUpdate.transition === "cleared" && !getDiskTestOverrideStatus().active) {
        mounts = mounts.filter((mount) => mount.path !== DISK_TEST_OVERRIDE_MOUNT_PATH);
        fraction = worstDiskFraction(mounts);
      }

      if (
        selfHelpFn !== null &&
        fraction !== null &&
        pressureLevelIndex(levelForFraction(fraction, resolved.disk.thresholds)) >= pressureLevelIndex("high") &&
        atMs - lastSelfHelpMs >= DISK_SELF_HELP_MIN_INTERVAL_MS
      ) {
        lastSelfHelpMs = atMs;
        // Individually guarded: a throwing pass (or store write) must
        // degrade to "self-help skipped", never to "alert skipped".
        try {
          const selfHelp: DiskSelfHelpResult = await selfHelpFn({
            nowMs: atMs,
            retention: resolved.retention,
          });
          recordResourceEvent("disk-self-help", { ...selfHelp });
          log.info(
            `disk self-help pass: history pruned ${selfHelp.historyPruned}, ` +
              `cron logs pruned ${selfHelp.cronLogsPruned}, ` +
              `sessions WAL ${selfHelp.sessionsWalCheckpointed ? "truncated" : "skipped"}, ` +
              `npx trees pruned ${selfHelp.npxTreesPruned} ` +
              `(${Math.round(selfHelp.npxBytesReclaimed / (1024 * 1024))} MB)`,
          );
        } catch (err) {
          log.warn(`disk self-help pass failed: ${String(err)}`);
        }
        if (token !== diskSampleToken) {
          return null;
        }
        // Re-measure so the alert only fires if pressure persists past the
        // pass. If the re-measure itself reads nothing, alert on the
        // pre-pass reading — the disk WAS measured at high moments ago;
        // staying silent on a flaky mount would be the wrong fail-open.
        const remeasuredReal = await sampleDiskMounts(targets, statfsFn);
        const remeasuredTest = getDiskTestOverrideMount();
        const remeasured = remeasuredTest ? [...remeasuredReal, remeasuredTest] : remeasuredReal;
        if (token !== diskSampleToken) {
          return null;
        }
        if (remeasured.length > 0) {
          mounts = remeasured;
          fraction = worstDiskFraction(mounts);
        }
      }

      // Attribution BEFORE the state-machine commit: a throwing attribution
      // seam must not eat the transition edge (the tracker would otherwise
      // already hold the new state, and the next sample would report
      // changed=false — the event/broadcast for the transition lost forever).
      // Prospective level ∨ current state covers both entering pressure and
      // the hysteresis hold.
      let attribution: DiskUsageEntry[] | undefined = lastDisk?.attribution;
      let attributionAtMs = lastDisk?.attributionAtMs;
      const underPressure =
        (fraction !== null && levelForFraction(fraction, resolved.disk.thresholds) !== "ok") ||
        diskTracker.current !== "ok";
      const attributionTtlMs = attributionSampler?.hasInProgressCycle()
        ? DISK_ATTRIBUTION_RESUME_DELAY_MS
        : underPressure
          ? DISK_ATTRIBUTION_TTL_MS
          : DISK_ATTRIBUTION_HEALTHY_TTL_MS;
      if (attributionFn !== null && (attribution === undefined || atMs - (attributionAtMs ?? 0) >= attributionTtlMs)) {
        attribution = await attributionFn();
        if (token !== diskSampleToken) {
          return null;
        }
        attributionAtMs = atMs;
      }

      const update = diskTracker.update(fraction);
      lastDisk = {
        state: update.state,
        atMs,
        fraction,
        mounts,
        ...(attribution !== undefined ? { attribution, attributionAtMs } : {}),
        ...(lastSelfHelpMs > 0 ? { selfHelpAtMs: lastSelfHelpMs } : {}),
      };
      return { changed: update.changed, previous: update.previous };
    } catch (err) {
      log.warn(`disk sample failed: ${String(err)}`);
      // Unknown, not stale: the cached section must not outlive a working
      // sampler (a pinned "critical" from before the mount died would be a
      // lie either way).
      lastDisk = null;
      commitDiskSafeguardSample([], atMs);
      return null;
    }
  };

  /** A hung statfs/mount must not wedge the MEMORY leg of the monitor. */
  const sampleDiskWithTimeout = async (atMs: number): Promise<{ changed: boolean; previous: PressureState } | null> => {
    let deadline: AbortSignal | undefined;
    try {
      // Stop waiting only: statfs takes no signal.
      return await withTimeout(
        (signal) => {
          deadline = signal;
          return sampleDisk(atMs);
        },
        { timeoutMs: DISK_SAMPLE_TIMEOUT_MS, label: "disk sample" },
      );
    } catch (error) {
      if (!deadline?.aborted || error !== deadline.reason) {
        throw error;
      }
      // Invalidate the in-flight sample so a late resolve cannot
      // commit state over a newer one.
      diskSampleToken += 1;
      lastDisk = null;
      commitDiskSafeguardSample([], Date.now());
      log.warn(`disk sample timed out after ${DISK_SAMPLE_TIMEOUT_MS}ms; treating disk as unknown`);
      return null;
    }
  };

  /**
   * The whole disk leg, detached from the tick: sample (with the timeout),
   * then enrich the already-published snapshot, record/broadcast a
   * transition, drive the disk alert tracker, and refresh the marker so the
   * ENOSPC forensics record carries the new reading. Runs concurrently with
   * at most itself (60s cadence vs 30s cap, and the token invalidates any
   * straggler); every failure is contained here — never the tick's counter.
   */
  const runDiskLeg = async (atMs: number): Promise<void> => {
    try {
      const diskResult = await sampleDiskWithTimeout(atMs);
      if (diskResult === null || stopped) {
        return;
      }
      const base = sharedState.lastSnapshot;
      if (!base) {
        return;
      }
      const disk = lastDisk;
      const diskTestOverride = getDiskTestOverrideStatus();
      const snapshot: ResourceSnapshot = disk ? { ...base, disk } : { ...base };
      if (!disk) {
        delete snapshot.disk;
      }
      if (diskTestOverride.active || diskTestOverride.clearing) {
        snapshot.diskTestOverride = diskTestOverride;
      } else {
        delete snapshot.diskTestOverride;
      }
      sharedState.lastSnapshot = snapshot;

      if (diskResult.changed) {
        const diskState = disk?.state ?? "ok";
        recordResourceEvent("disk-pressure", {
          from: diskResult.previous,
          to: diskState,
          fraction: disk?.fraction ?? null,
          mounts: disk?.mounts.map((m) => ({
            label: m.label,
            path: m.path,
            fraction: Number(m.fraction.toFixed(4)),
          })),
          attribution: disk?.attribution?.slice(0, 3),
        });
        log.info(
          `disk pressure ${diskResult.previous} -> ${diskState}` +
            (disk?.fraction != null ? ` (worst mount ${(disk.fraction * 100).toFixed(1)}% used)` : ""),
        );
        try {
          opts.onDiskStateChange?.(snapshot, diskResult.previous);
        } catch (err) {
          log.warn(`disk state change handler failed: ${String(err)}`);
        }
      }

      // Driven only after a successful sample: an errored sample is
      // "unknown", which must not alert (fail open) and must not advance
      // the episode state either way.
      if (resolved.alerts.enabled) {
        for (const action of diskAlertTracker.update(disk?.state ?? "ok", atMs)) {
          recordResourceEvent("disk-alert", {
            kind: action.kind,
            level: action.level,
            tier: action.tier,
            episodeId: action.episodeId,
            persistedHigh: action.persistedHigh,
          });
          log.info(`disk alert: ${action.kind} at ${action.level} (episode ${action.episodeId})`);
          emitResourceDiskAlert({
            action,
            snapshot,
            openChatAtCritical: resolved.alerts.openChatAtCritical,
          });
        }
      }

      // Disk factors into the turn queue (#223): critical disk pauses
      // background turn dispatch while interactive keeps running. This sits in
      // the disk leg, not the memory leg, because the disk tracker is updated
      // here -- reading it from the memory tick applies the hold up to a full
      // sample interval late and, worse, leaves an explicit post-cleanup
      // refresh unable to clear it. The <1%-free safeguard latch keeps its own
      // hold key so either can clear independently, and same-value calls are
      // deduped inside the setter.
      setTurnBackgroundHold(
        "disk-critical",
        diskTracker.current === "critical" ? "disk critical: free space is nearly exhausted" : null,
      );
      setTurnBackgroundHold(
        "disk-safeguard",
        sharedState.diskSafeguard.active ? "disk safeguard: agent work is blocked until space is freed" : null,
      );

      if (sharedState.diskSafeguard.active || diskTracker.current === "critical") {
        rescheduleForUrgentDisk?.();
      }

      await writeMarker(snapshot);
    } catch (err) {
      log.warn(`disk leg failed: ${String(err)}`);
    }
  };

  let diskLegInFlight: Promise<void> | null = null;
  let explicitDiskRefreshInFlight: Promise<void> | null = null;
  const requestDiskLeg = (atMs: number): Promise<void> => {
    if (diskLegInFlight) {
      return diskLegInFlight;
    }
    const promise = runDiskLeg(atMs).finally(() => {
      if (diskLegInFlight === promise) {
        diskLegInFlight = null;
      }
    });
    diskLegInFlight = promise;
    return promise;
  };
  const refreshDisk = async (): Promise<DiskSnapshot | null> => {
    if (stopped || !resolved.enabled || !resolved.disk.enabled) {
      return sharedState.lastSnapshot?.disk ?? null;
    }
    if (!explicitDiskRefreshInFlight) {
      const alreadyRunning = diskLegInFlight;
      const promise = (async () => {
        // A scheduled sample that started before this request is not a fresh
        // post-action reading. Let it finish, then take one new sample.
        if (alreadyRunning) {
          await alreadyRunning;
        }
        if (!stopped && resolved.enabled && resolved.disk.enabled) {
          await requestDiskLeg(Date.now());
        }
      })().finally(() => {
        if (explicitDiskRefreshInFlight === promise) {
          explicitDiskRefreshInFlight = null;
        }
      });
      explicitDiskRefreshInFlight = promise;
    }
    await explicitDiskRefreshInFlight;
    return sharedState.lastSnapshot?.disk ?? null;
  };
  sharedState.requestDiskRefresh = refreshDisk;

  /**
   * Every input, once at boot, and again only when the binding input changes.
   * An operator asking "what actually bounds this instance" gets the answer
   * from the journal or from `resource_events` in history.db without
   * re-deriving it, and a node that fills up under a co-tenant says so once
   * rather than every ten seconds.
   */
  let lastCeilingBound: MemoryCeilingBound | null = null;
  const reportMemoryCeiling = (ceiling: MemoryCeiling) => {
    if (ceiling.boundBy === lastCeilingBound) {
      return;
    }
    const previous = lastCeilingBound;
    lastCeilingBound = ceiling.boundBy;
    log.info(describeMemoryCeiling(ceiling));
    recordResourceEvent("memory-ceiling", {
      from: previous,
      to: ceiling.boundBy,
      ceilingBytes: ceiling.ceilingBytes,
      limitBytes: ceiling.limitBytes,
      nodeTotalBytes: ceiling.nodeTotalBytes,
      nodeAvailableBytes: ceiling.nodeAvailableBytes,
      requestBytes: ceiling.requestBytes,
      reserveBytes: ceiling.reserveBytes,
    });
  };

  const tick = async () => {
    tickStartedAtMs = Date.now();
    try {
      const atMs = tickStartedAtMs;
      const memory = reader.readMemory() ?? CgroupReader.devFallbackMemory();
      // One ceiling, resolved here and used by the fraction below and by exec
      // admission, so the two can never disagree about what this instance can
      // actually have. Where the node can honour the limit it IS the limit.
      const ceiling = resolveMemoryCeilingFor({ reader, memory, cfg: cfgSnapshot });
      reportMemoryCeiling(ceiling);
      const cpuRaw = reader.readCpu();

      let cpuPercent: number | null = null;
      let throttledPercent: number | null = null;
      let cpuLimit: number | null = cpuRaw?.cpuLimit ?? null;
      if (cpuRaw) {
        if (lastCpu && atMs > lastCpu.atMs) {
          const wallUsec = (atMs - lastCpu.atMs) * 1000;
          const cpus = cpuRaw.cpuLimit ?? os.cpus().length ?? 1;
          cpuPercent = Math.max(0, Math.min(100, ((cpuRaw.usageUsec - lastCpu.usageUsec) / (wallUsec * cpus)) * 100));
          throttledPercent = Math.max(
            0,
            Math.min(100, ((cpuRaw.throttledUsec - lastCpu.throttledUsec) / wallUsec) * 100),
          );
        }
        lastCpu = { atMs, usageUsec: cpuRaw.usageUsec, throttledUsec: cpuRaw.throttledUsec };
      }
      // Development Testing injection (#432) joins the real reading with
      // max(), so a simulation can only make throttling look worse. Applied
      // here, above the tracker, so the state machine, the snapshot, the
      // history row and the status tool all agree on one number.
      throttledPercent = applyCpuTestOverride(throttledPercent);

      const update = tracker.update({
        atMs,
        usedBytes: memory.workingSetBytes,
        // The nominal cgroup limit, deliberately, for this release. The
        // ceiling beside it (`resource-memory-ceiling.ts`) is the honest
        // denominator and exec admission already applies its budget to it,
        // but the tracker, the slope escalator, the PSI guard and the
        // governor's posture stay on exactly the number they had. Posture is
        // customer-visible under load -- lanes narrow, cron defers -- and this
        // ships to every tenant at once, so the switch waits for a soak with
        // the ceiling reported beside the old fraction. It is this one line.
        limitBytes: memory.limitBytes,
        psi: reader.readMemoryPressure(),
        chargedBytes: memory.currentBytes,
        // The sampler's own cadence and the gap it actually observed (#575):
        // a starved sampler is treated as one level of pressure by the tracker.
        sampleIntervalMs: resolved.sampleSeconds * 1000,
        ...(lastTickAtMs === null ? {} : { observedIntervalMs: atMs - lastTickAtMs }),
      });
      // One line per EPISODE, not per tick, at WARN on entry so "is this
      // triggering continually" is answerable from the journal by counting
      // lines (#575). Recovery at INFO so the pairs are visible without
      // inflating that count.
      if (update.starvation.entered) {
        log.warn(
          `sampler starved: gap ${Math.round((update.starvation.gapMs ?? 0) / 1000)}s on a ${resolved.sampleSeconds}s cadence; treating as pressure, posture now ${update.state}`,
        );
      } else if (update.starvation.recovered) {
        log.info(
          `sampler recovered: ${resolved.sampleSeconds}s cadence restored; starvation pressure released, posture now ${update.state}`,
        );
      }
      const cpuUpdate = cpuTracker.update({ atMs, throttledPercent });
      recentPressurePeak = updateRecentPressurePeak({
        current: recentPressurePeak,
        state: update.state,
        fraction: update.fraction,
        atMs,
      });

      // Disk moves slowly: statfs every Nth tick, cached in between (the
      // first tick samples so boot has data). Fire-and-forget: the memory
      // leg — snapshot publish, governor edge, memory alerts, the OOM
      // marker — must never wait on disk I/O; even the 30s sample timeout
      // would make freshly published snapshots read stale (staleness cutoff
      // is max(3x interval, 30s)). The continuation enriches the shared
      // snapshot when it completes.
      const urgentDiskSampling = sharedState.diskSafeguard.active || diskTracker.current === "critical";
      const diskDue = resolved.disk.enabled && (urgentDiskSampling || tickCount % resolved.disk.sampleEveryTicks === 0);
      tickCount += 1;
      if (diskDue) {
        void requestDiskLeg(atMs);
      }

      const snapshot: ResourceSnapshot = {
        v: 1,
        atMs,
        state: update.state,
        sampleIntervalMs: resolved.sampleSeconds * 1000,
        ...(lastTickAtMs === null ? {} : { observedIntervalMs: atMs - lastTickAtMs }),
        ...(update.starvation.active ? { samplerStarved: true as const } : {}),
        // Stamped from THIS tick so the next one reports a real gap. Set here
        // rather than at tick entry: a tick that throws must not make the next
        // gap look normal by pretending this one completed.
        cgroupMode: reader.cgroupMode,
        memory: {
          currentBytes: memory.currentBytes,
          workingSetBytes: memory.workingSetBytes,
          limitBytes: memory.limitBytes,
          fraction: update.fraction,
          ceilingBytes: ceiling.ceilingBytes,
          ceilingBoundBy: ceiling.boundBy,
          nodeAvailableBytes: ceiling.nodeAvailableBytes,
          requestBytes: ceiling.requestBytes,
          anonBytes: memory.anonBytes,
          fileBytes: memory.fileBytes,
          slabReclaimableBytes: memory.slabReclaimableBytes,
          peakBytes: memory.peakBytes,
          oomKillCount: memory.oomKillCount,
        },
        cpu: { percent: cpuPercent, throttledPercent, cpuLimit, state: cpuUpdate.state },
        activity: {
          activeTasks: getActiveTaskCount(),
          queuedTasks: getTotalQueuedTaskCount(),
        },
        topProcesses: attributeProcessesToRuns(reader.listProcesses(512), getProcessSupervisor().listRecords()).slice(
          0,
          TOP_PROCESS_COUNT,
        ),
        gateway: readGatewayMemory(),
        projectedMsToLimit: update.projectedMsToLimit,
        ...(recentPressurePeak ? { recentPressurePeak } : {}),
        ...(lastDisk ? { disk: lastDisk } : {}),
        ...(sharedState.diskSafeguard.active ? { diskSafeguard: sharedState.diskSafeguard } : {}),
        ...(() => {
          const diskTestOverride = getDiskTestOverrideStatus();
          return diskTestOverride.active || diskTestOverride.clearing ? { diskTestOverride } : {};
        })(),
        ...(() => {
          const cpuTestOverride = getCpuTestOverrideStatus();
          return cpuTestOverride.active ? { cpuTestOverride } : {};
        })(),
      };
      sharedState.lastSnapshot = snapshot;

      recordResourceSample({
        atMs,
        memUsedBytes: memory.workingSetBytes,
        memPeakBytes: memory.workingSetBytes,
        memLimitBytes: memory.limitBytes,
        memCeilingBytes: ceiling.ceilingBytes,
        cpuPercent,
        cpuThrottledPercent: throttledPercent,
        activeTasks: snapshot.activity.activeTasks,
        queuedTasks: snapshot.activity.queuedTasks,
        processCount: snapshot.topProcesses.length,
        // The overall level joins CPU in (#223): a CPU-only storm must not
        // record as "ok" the way the 2026-07-27 incident did. The memory
        // series and events above stay memory-only (#185 honesty).
        stateLevel: pressureStateLevel(joinPressureStates(update.state, cpuUpdate.state)),
      });

      if (cpuUpdate.changed) {
        recordResourceEvent("cpu-pressure", {
          from: cpuUpdate.previous,
          to: cpuUpdate.state,
          avgThrottledPercent: cpuUpdate.avgThrottledPercent,
          cpuPercent,
          cpuLimit,
        });
        log.info(
          `cpu pressure ${cpuUpdate.previous} -> ${cpuUpdate.state}` +
            (cpuUpdate.avgThrottledPercent !== null
              ? ` (throttled ${cpuUpdate.avgThrottledPercent.toFixed(1)}% over the last minute)`
              : ""),
        );
        // The governor subscribes to this emit; a CPU edge must reconcile
        // posture exactly like a memory edge. Skip when the memory update
        // also changed — the emit below already covers it.
        if (!update.changed) {
          emitResourcePressureChange(snapshot, update.previous);
        }
      }

      if (update.changed) {
        recordResourceEvent("pressure", {
          from: update.previous,
          to: update.state,
          fraction: update.fraction,
          ceilingBytes: ceiling.ceilingBytes,
          ceilingBoundBy: ceiling.boundBy,
          limitBytes: memory.limitBytes,
          nodeAvailableBytes: ceiling.nodeAvailableBytes,
          requestBytes: ceiling.requestBytes,
          slopeEscalated: update.slopeEscalated,
          psiEscalated: update.psiEscalated,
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
          log.info(`pressure alert: ${action.kind} at ${action.level} (episode ${action.episodeId})`);
          emitResourcePressureAlert({
            action,
            snapshot,
            openChatAtCritical: resolved.alerts.openChatAtCritical,
          });
        }
      }

      await writeMarker(snapshot);
      lastTickAtMs = atMs;

      if (atMs - lastMaintainMs >= MAINTENANCE_INTERVAL_MS) {
        lastMaintainMs = atMs;
        maintainResourceStore({ nowMs: atMs, retention: resolved.retention });
      }

      // Guarded like the self-help pass: a throwing prune degrades to "not
      // pruned this day", never to a tick failure. The first pass runs shortly
      // after boot, which is also when nothing is executing out of a tree.
      if (npxPruneFn !== null && atMs - lastNpxPruneMs >= NPX_PRUNE_INTERVAL_MS) {
        lastNpxPruneMs = atMs;
        try {
          const pruned = await npxPruneFn({ nowMs: atMs });
          if (pruned.removed.length > 0) {
            recordResourceEvent("npx-prune", {
              removed: pruned.removed.length,
              bytesReclaimed: pruned.bytesReclaimed,
            });
          }
        } catch (err) {
          log.warn(`npx install-tree prune failed: ${String(err)}`);
        }
      }

      consecutiveFailures = 0;
    } catch (err) {
      consecutiveFailures += 1;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        log.error(`resource monitor disabled after ${consecutiveFailures} consecutive failures: ${String(err)}`);
        recordResourceEvent("monitor-disabled", { error: String(err) });
        stop();
        return;
      }
      log.warn(`resource sample failed (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}): ${String(err)}`);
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
    const diskUrgent = sharedState.diskSafeguard.active || diskTracker.current === "critical";
    const cadenceMs = diskUrgent
      ? Math.min(resolved.sampleSeconds * 1000, DISK_EMERGENCY_SAMPLE_INTERVAL_MS)
      : resolved.sampleSeconds * 1000;
    // FIXED INTERVAL, measured from when the last tick STARTED, not from when
    // it finished (#575). Scheduled from completion, the cadence was "interval
    // plus however long the tick took", and every slow tick compounded into
    // the next gap -- so under exactly the GC thrash a runaway climb produces,
    // the sampler fell further behind the more it was needed, and a gap read
    // by #570 measured our own backlog as much as the box. Anchoring to the
    // start keeps the cadence honest; the floor stops a tick slower than its
    // own cadence from turning into a busy loop.
    const elapsedMs = tickStartedAtMs === null ? 0 : Math.max(0, Date.now() - tickStartedAtMs);
    const delayMs = Math.max(MIN_SCHEDULE_DELAY_MS, cadenceMs - elapsedMs);
    timer = setTimeout(() => {
      timer = null;
      // Through the periodic seam, and by the `runPeriodicTask` door rather than
      // `startPeriodicTask`, because this is a self-rescheduling chain and not a
      // `setInterval`. Its prefix is worth having: the tick reads memory, CPU
      // and the cgroup counters synchronously before it awaits anything.
      void runPeriodicTask("resource-sample", tick).finally(() => schedule(generation));
    }, delayMs);
    timer.unref?.();
  };

  rescheduleForUrgentDisk = () => {
    // If the disk leg finishes before tick(), its finally path has not armed a
    // timer yet and will already observe the urgent state. Only replace an
    // existing normal-cadence timer, avoiding a second timer chain.
    if (!timer || stopped || !resolved.enabled) {
      return;
    }
    clearTimeout(timer);
    timer = null;
    schedule(runGeneration);
  };

  const startChain = () => {
    runGeneration += 1;
    const generation = runGeneration;
    void runPeriodicTask("resource-sample", tick).finally(() => schedule(generation));
  };

  const stop = () => {
    stopped = true;
    runGeneration += 1;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (sharedState.requestDiskRefresh === refreshDisk) {
      sharedState.requestDiskRefresh = null;
    }
    attributionSampler?.reset();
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
    updateConfig: (cfg: PlayerOneConfig) => {
      const next = resolveResourcesConfig(cfg);
      cfgSnapshot = cfg;
      const wasEnabled = resolved.enabled;
      const thresholdsChanged = JSON.stringify(next.thresholds) !== JSON.stringify(resolved.thresholds);
      const cooldownChanged = next.alerts.cooldownMs !== resolved.alerts.cooldownMs;
      // Both sides come from resolveResourcesConfig, so key order is stable.
      const diskChanged = JSON.stringify(next.disk) !== JSON.stringify(resolved.disk);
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
        diskAlertTracker = createDiskAlertTracker(next.alerts.cooldownMs);
      }
      if (diskChanged) {
        // Re-derive from scratch: fresh state machine, drop the cached
        // section (a disabled disk watch must disappear from the snapshot
        // immediately, not linger stale), resample on the next tick. The
        // token bump invalidates an in-flight sample so it cannot re-commit
        // a section for the OLD config after this reset.
        diskSampleToken += 1;
        diskTracker = new DiskPressureTracker(next.disk.thresholds);
        lastDisk = null;
        tickCount = 0;
        attributionSampler?.reset();
      }
      if (!next.enabled) {
        runGeneration += 1;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      }
      if (next.enabled && !wasEnabled && !stopped) {
        // Fresh start: an hours-old cached disk section must not be
        // republished as current, and the first tick must sample disk.
        diskSampleToken += 1;
        tickCount = 0;
        lastDisk = null;
        startChain();
      }
      // Interval changes take effect on the next schedule() naturally.
    },
  };
}

function safeLoadConfig(): PlayerOneConfig | undefined {
  try {
    return loadConfig();
  } catch {
    return undefined;
  }
}
