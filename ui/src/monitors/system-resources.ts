import type { GatewayClient } from "../gateway/client";
import { ResourceMonitor } from "./resource-monitor";

// ---------------------------------------------------------------------------
// Types (mirror the runtime wire shapes -- the UI redeclares, no shared
// package). Canonical source: runtime/src/infra/resource-monitor.ts
// (ResourceSnapshot) and runtime/src/gateway/server-methods/system-resources.ts.
// ---------------------------------------------------------------------------

export type PressureState = "ok" | "elevated" | "high" | "critical";

/** cgroup envelope the sampler found: full v2, legacy v1, or none (non-Linux
 *  dev fallback where readings cover the runtime process only). */
export type CgroupMode = "v2" | "v1" | "none";

export interface ResourceProcess {
  pid: number;
  ppid: number | null;
  name: string;
  rssBytes: number;
  /** Present when the process belongs to a supervised command run. */
  owner?: {
    runId: string;
    sessionKey: string;
    command: string;
  };
}

export interface GatewayMemory {
  rssBytes: number;
  heapTotalBytes: number;
  heapUsedBytes: number;
  externalBytes: number;
  arrayBuffersBytes: number;
  heapLimitBytes: number;
  uptimeSeconds: number;
}

export interface RecentPressurePeak {
  atMs: number;
  state: "high" | "critical";
  fraction: number | null;
}

export interface DiskMountSample {
  path: string;
  /** Short display name ("state", "workspace", or the configured path). */
  label: string;
  totalBytes: number;
  freeBytes: number;
  /** used/total in 0..1. */
  fraction: number;
  /** True when this mount is the same filesystem as `/`, so its unattributed
 *  remainder really does contain the operating system. Omitted by older
 *  runtimes: absent means unknown, and we then decline to call it the system. */
  sharesRootFilesystem?: boolean;
}

export interface DiskUsageEntry {
  label: string;
  path: string;
  bytes: number;
  /** True when the bounded walk hit its entry budget under this label. */
  truncated: boolean;
  /** True when Player One is not permitted to read this path, so it can never be
   *  sized. Unlike `truncated`, retrying will not help. Older runtimes omit
   *  it. */
  unreadable?: boolean;
  /** Largest contributors inside this category (which workspace, which tool).
   *  Absent for categories that are not containers, and on older runtimes. */
  children?: DiskUsageChild[];
}

export interface DiskUsageChild {
  name: string;
  bytes: number;
  truncated: boolean;
}

/** Disk section (#138 Phase 5); absent on older runtimes = unknown. */
export interface DiskSnapshot {
  /** Own pressure state (worst watched mount, disk thresholds). */
  state: PressureState;
  /** Disk samples every Nth tick, so this can lag snapshot.atMs by ~a minute. */
  atMs: number;
  fraction: number | null;
  mounts: DiskMountSample[];
  /** Storage breakdown, largest first. Refreshed on a slow TTL while healthy
   *  and faster under pressure; absent on older runtimes until first measured. */
  attribution?: DiskUsageEntry[];
  attributionAtMs?: number;
  selfHelpAtMs?: number;
}

export interface DiskSafeguardStatus {
  active: boolean;
  episodeId: string | null;
  enteredAtMs: number | null;
  updatedAtMs: number | null;
  recoverySamples: number;
  triggerMounts: DiskMountSample[];
}

export interface DiskTestOverrideStatus {
  active: boolean;
  freePercent: number | null;
  updatedAtMs: number | null;
  clearing: boolean;
}

export interface ResourceSnapshot {
  v: 1;
  /** Server clock (ms) of the sample. Never compare to Date.now(). */
  atMs: number;
  state: PressureState;
  sampleIntervalMs: number;
  cgroupMode: CgroupMode;
  memory: {
    currentBytes: number;
    /** current minus inactive file cache -- the OOM-relevant figure. */
    workingSetBytes: number;
    /** null when the environment imposes no memory limit. */
    limitBytes: number | null;
    /** workingSetBytes / limitBytes in 0..1; null when there is no limit. */
    fraction: number | null;
    /** Anonymous and reclaimable file-cache breakdown; optional on older runtimes. */
    anonBytes?: number | null;
    fileBytes?: number | null;
  };
  cpu: {
    /** Whole-container CPU%, 0..100; null on the first sample / counter reset. */
    percent: number | null;
    throttledPercent: number | null;
    /** Effective CPU allowance in cores (may be fractional); null = unlimited. */
    cpuLimit: number | null;
  };
  activity: {
    activeTasks: number;
    queuedTasks: number;
  };
  /** Largest-RSS first, up to 8. */
  topProcesses: ResourceProcess[];
  /** The runtime process's own runtime split; optional on older runtimes. */
  gateway?: GatewayMemory;
  /** Retained high-water evidence after live pressure recovers. */
  recentPressurePeak?: RecentPressurePeak;
  projectedMsToLimit: number | null;
  disk?: DiskSnapshot;
  diskSafeguard?: DiskSafeguardStatus;
  diskTestOverride?: DiskTestOverrideStatus;
}

export interface BrowserResourceStatus {
  sessions: Array<{
    profile: string;
    transportPid: number | null;
    ageMs: number;
    idleMs: number;
    ready: boolean;
    activeCalls: number;
    owned: boolean;
  }>;
  recentReleases: Array<{
    atMs: number;
    profile: string;
    tier: 1 | 2;
    note: string;
  }>;
  processes: {
    /** False when the runtime could not inspect /proc; unknown is not zero. */
    available: boolean;
    /** Ownership-proved managed browser and transport processes. */
    count: number | null;
    /** Sum of RssAnon, only when every counted process was measurable. */
    privateBytes: number | null;
    measuredCount: number;
  };
  /** Managed runtime profiles. Optional on older runtimes. */
  profiles?: Array<{
    profile: string;
    transport: "cdp" | "chrome-mcp";
    /** Open page tabs reported by the managed runtime; null when it cannot be inspected. */
    tabCount: number | null;
    processCount: number | null;
    state: "running" | "starting";
    connectionCount: number;
    activeCalls: number;
    idleMs: number | null;
  }>;
}

export interface ResourceGovernorStatus {
  enabled: boolean;
  mode: "dark" | "enforce";
  posture: "normal" | "conserve" | "shed" | "halt";
  pressureState: PressureState | null;
  stale: boolean;
  sinceMs: number | null;
  restrictions: string[];
  decisions: Record<string, number>;
}

export interface ExecReservationStatus {
  reservationCount: number;
  activeReservedBytes: number;
  reservations: Array<{
    reservationId: string;
    reservedBytes: number;
    createdAtMs: number;
    ageMs: number;
    state: "pending" | "running";
    owner: {
      agentId?: string;
      sessionKey?: string;
      runId?: string;
      pid?: number;
    };
  }>;
  reconciliation: {
    checkedAtMs: number;
    released: Array<{
      reservationId: string;
      reason: "settled" | "orphaned" | "invalid";
    }>;
  };
}

/** Payload of the `system.resources.status` RPC. */
export interface SystemResourcesStatusPayload {
  available: boolean;
  /** Server-side staleness (sampler missed beats by the SERVER's clock). */
  stale: boolean;
  snapshot: ResourceSnapshot | null;
  /** Distinct agents with an in-flight run in the current runtime process. */
  agentsRunning?: number;
  diskSafeguard?: DiskSafeguardStatus;
  diskTestOverride?: DiskTestOverrideStatus;
  safeMode?: SafeModeStatus;
  browser?: BrowserResourceStatus;
  governor?: ResourceGovernorStatus;
  execReservations?: ExecReservationStatus;
}

/** OOM-aware boot state (#138 Phase 4). Canonical shape:
 *  runtime/src/infra/resource-safe-mode.ts (SafeModeStatus). A breaker lock
 *  (`locked`) persists on disk across restarts and only an operator clear
 *  releases it -- a tenant sat blocked for eleven days on one before the UI
 *  surfaced it, which is why this exists. */
export interface SafeModeStatus {
  active: boolean;
  /** Breaker-locked: repeated probable-OOM boots; never expires on its own. */
  locked: boolean;
  cause: "probable-oom" | "breaker-locked" | null;
  sinceMs: number | null;
  /** Non-locked holds expire here; null while locked or inactive. */
  expiresAtMs: number | null;
  probableOomBootsInWindow: number;
}

/** One point of the client-built sparkline ring. The status RPC carries no
 *  recent series, so the monitor assembles one: seeded from the raw history
 *  RPC, then extended with one point per status poll / pressure event. */
export interface SystemResourcesRingPoint {
  atMs: number;
  cpuPercent: number | null;
  memUsedBytes: number | null;
  memLimitBytes: number | null;
}

export interface SystemResourcesState {
  available: boolean;
  /** Server-side staleness flag, verbatim from the status RPC. */
  stale: boolean;
  snapshot: ResourceSnapshot | null;
  agentsRunning: number;
  /** Explicit top-level status from current runtimes; null means unsupported. */
  diskSafeguard: DiskSafeguardStatus | null;
  /** Persistent Development Testing override; null means unsupported. */
  diskTestOverride: DiskTestOverrideStatus | null;
  /** OOM safe-mode / breaker state; null means unsupported (older runtime). */
  safeMode: SafeModeStatus | null;
  /** Ownership-safe managed-browser inventory; null means unsupported. */
  browser: BrowserResourceStatus | null;
  /** Load-shedding posture; null means unsupported. */
  governor: ResourceGovernorStatus | null;
  /** Protected command-memory reservations; null means unsupported. */
  execReservations: ExecReservationStatus | null;
  /** Sparkline ring, oldest to newest, capped at RECENT_RING_CAP. */
  recent: SystemResourcesRingPoint[];
  /** CLIENT clock (ms) of when this state last arrived (fetch or event).
   *  Client-side staleness compares client-to-client, so server/client clock
   *  skew can never make fresh data look stale (or vice versa). */
  lastReceivedAtMs: number;
}

/** Wire payload of the `system.resources.pressure` broadcast (fires on state
 *  CHANGE only, not per sample). */
export interface SystemResourcesPressureEvent {
  snapshot: ResourceSnapshot;
  previous: PressureState;
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/** Client staleness floor: the hook polls every 15s regardless of the server's
 *  sample interval, so a short `resources.sampleSeconds` (valid down to 2s)
 *  must not flag healthy data stale between polls. Three missed polls,
 *  mirroring the server's own `max(3x interval, 30s)` clamp. */
export const STALE_FLOOR_MS = 45_000;

/** True once no payload has arrived for over 2.5x the sampling interval
 *  (floored to STALE_FLOOR_MS) -- the chip dims and the panel shows its stale
 *  banner. Complements the server-side `stale` flag: this one catches a dead
 *  WS/poll path, the server's catches a wedged sampler. All arguments are
 *  CLIENT-clock ms. */
export function isStale(
  lastReceivedAtMs: number,
  sampleIntervalMs: number,
  nowMs: number,
): boolean {
  return nowMs - lastReceivedAtMs > Math.max(2.5 * sampleIntervalMs, STALE_FLOOR_MS);
}

/** Kernel comm names are capped at 15 chars and still carry the legacy binary
 *  names; map them to product names for display (the UI shows Player One, never
 *  Player One). The wire value is untouched -- this is presentation only. */
export function displayProcessName(name: string): string {
  if (/^player-one-gatewa/i.test(name)) return "player-one-gateway";
  if (/^player-one/i.test(name)) return "easy";
  return name;
}

/** Collapse the four server pressure states into the three UI tones. The
 *  server's state is the single source of truth -- the UI never re-derives
 *  thresholds from the raw numbers. */
export function pressureTone(state: PressureState): "ok" | "warn" | "bad" {
  switch (state) {
    case "ok":
      return "ok";
    case "elevated":
      return "warn";
    case "high":
    case "critical":
      return "bad";
  }
}

// ---------------------------------------------------------------------------
// Disk storage breakdown (Resources page)
// ---------------------------------------------------------------------------

/** Consumer names for the runtime's storage-breakdown labels. The wire keeps
 *  the machine label; this is presentation only. */
const DISK_CATEGORY_NAMES: Record<string, string> = {
  workspace: "Workspace",
  sessions: "Sessions",
  media: "Media",
  databases: "Databases",
  jobs: "Jobs",
  logs: "Logs",
  memory: "Agent memory",
  cron: "Scheduled tasks",
  "resource-monitor": "Monitoring",
  // The runtime derives categories from the state dirs themselves, so these
  // names cover the growers that turn up on a real instance. An unmapped
  // label still renders (title-cased) rather than disappearing.
  // NOT "caches": this is the persistent tools directory, mostly installed
  // SDKs, global packages and binaries on PATH. Calling it a cache invites an
  // agent to reclaim a working toolchain.
  tools: "Installed tools",
  "runtime-principals": "Sandbox homes",
  browser: "Browser data",
  skills: "Skills",
  other: "Other",
};

/** Stable colour identity: a category keeps its palette slot across samples
 *  even as sizes reorder the segments. Unknown labels hash to a slot. */
const DISK_CATEGORY_ORDER = Object.keys(DISK_CATEGORY_NAMES);

export function diskCategoryName(label: string): string {
  const known = DISK_CATEGORY_NAMES[label];
  if (known) return known;
  const clean = label.replace(/-+/g, " ").trim();
  return clean ? clean[0].toUpperCase() + clean.slice(1) : label;
}

export function diskCategoryColorIndex(label: string, paletteSize: number): number {
  if (paletteSize <= 0) return 0;
  const known = DISK_CATEGORY_ORDER.indexOf(label);
  if (known >= 0) return known % paletteSize;
  let hash = 0;
  for (let i = 0; i < label.length; i += 1) hash = (hash * 31 + label.charCodeAt(i)) | 0;
  return Math.abs(hash) % paletteSize;
}

/**
 * What the leftover is called depends on what is actually under the mount, so
 * it is decided per mount rather than guessed once. When the mount IS the root
 * filesystem the remainder genuinely contains the operating system and
 * everything else on the box. On a dedicated data volume -- a tenant's PVC, a
 * second disk -- the OS is on another filesystem entirely, and calling this
 * "System" is what sent an agent measuring /usr and /app to explain a number
 * they contribute nothing to. An older runtime omits the flag; unknown falls
 * back to the name that cannot be wrong.
 */
export function residualNameForMount(mount: DiskMountSample): string {
  return mount.sharesRootFilesystem === true ? "System" : "Other storage";
}

export function diskMountName(label: string): string {
  // "App data" undersold it: this mount holds the operator's workspaces and
  // files, not just the application's own state, and on a hosted instance it
  // is simply their machine's disk.
  if (label === "state") return "Main disk";
  if (label === "workspace") return "Workspace";
  return label;
}

export interface DiskMountBreakdown {
  mount: DiskMountSample;
  /** Breakdown entries on this mount, largest first (server order). */
  entries: DiskUsageEntry[];
  usedBytes: number;
  /** Used bytes no entry accounts for. Rendered as "System", but named for
   *  what it is: a residual, not a measurement. It is only as honest as the
   *  categories are complete — every grower the runtime fails to measure
   *  lands here and reads as though it were not ours, which is how 14 GB of a
   *  20 GB tenant PVC once presented as system files. Check `scanTruncated`
   *  before drawing any conclusion from its size. */
  unattributedBytes: number;
  /** True when any category on this mount hit its scan limit, which means
   *  part of the residual is really that category. */
  scanTruncated: boolean;
}

/** Attach each breakdown entry to the mount whose path is its longest prefix.
 *  The state dir and workspace usually share one filesystem, so in practice
 *  everything lands on one bar; an entry that matches no mount falls back to
 *  the first (state) mount rather than disappearing. */
export function diskMountBreakdowns(
  mounts: readonly DiskMountSample[],
  attribution: readonly DiskUsageEntry[] | undefined,
): DiskMountBreakdown[] {
  const normalise = (p: string) => `${p.replace(/\\+/g, "/").replace(/\/+$/, "")}/`;
  const byMountPath = new Map<string, DiskUsageEntry[]>(
    mounts.map((mount) => [mount.path, []]),
  );
  for (const entry of attribution ?? []) {
    let best: DiskMountSample | undefined;
    let bestLength = -1;
    const entryPath = entry.path ? normalise(entry.path) : "";
    for (const mount of mounts) {
      const mountPath = normalise(mount.path);
      if (entryPath.startsWith(mountPath) && mountPath.length > bestLength) {
        best = mount;
        bestLength = mountPath.length;
      }
    }
    const target = best ?? mounts[0];
    if (target) byMountPath.get(target.path)?.push(entry);
  }
  return mounts.map((mount) => {
    const entries = byMountPath.get(mount.path) ?? [];
    const usedBytes = Math.max(0, mount.totalBytes - mount.freeBytes);
    const attributed = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    return {
      mount,
      entries,
      usedBytes,
      unattributedBytes: Math.max(0, usedBytes - attributed),
      scanTruncated: entries.some((entry) => entry.truncated),
    };
  });
}

/** ~40 points x 10s sampling covers a little over the 5-minute window the
 *  dropdown sparklines show. */
export const RECENT_RING_CAP = 40;

/** Window the ring is seeded with from raw history on first load. */
export const RECENT_RING_WINDOW_MS = 5 * 60_000;

/** Append the snapshot to the sparkline ring: dedupes on atMs (a poll can
 *  return the same sample twice inside one 10s server tick) and caps length. */
export function appendRingPoint(
  ring: SystemResourcesRingPoint[],
  snapshot: ResourceSnapshot | null,
): SystemResourcesRingPoint[] {
  if (!snapshot) return ring;
  const last = ring[ring.length - 1];
  if (last && last.atMs >= snapshot.atMs) return ring;
  const next = [
    ...ring,
    {
      atMs: snapshot.atMs,
      cpuPercent: snapshot.cpu.percent,
      memUsedBytes: snapshot.memory.workingSetBytes,
      memLimitBytes: snapshot.memory.limitBytes,
    },
  ];
  return next.length > RECENT_RING_CAP ? next.slice(next.length - RECENT_RING_CAP) : next;
}

/** Merge a history seed with points received while that request was in flight.
 * Live points win on identical timestamps, and the result remains ordered and
 * capped like the normal ring. */
export function mergeResourceHistory(
  history: SystemResourcesRingPoint[],
  live: SystemResourcesRingPoint[],
): SystemResourcesRingPoint[] {
  const byTimestamp = new Map<number, SystemResourcesRingPoint>();
  for (const point of history) byTimestamp.set(point.atMs, point);
  for (const point of live) byTimestamp.set(point.atMs, point);
  const merged = [...byTimestamp.values()].sort((a, b) => a.atMs - b.atMs);
  return merged.length > RECENT_RING_CAP
    ? merged.slice(merged.length - RECENT_RING_CAP)
    : merged;
}

// ---------------------------------------------------------------------------
// Monitor
// ---------------------------------------------------------------------------

interface HistorySamplesPayload {
  samples?: Array<{
    atMs: number;
    memUsedBytes: number | null;
    memLimitBytes: number | null;
    cpuPercent: number | null;
  }>;
}

export class SystemResourcesMonitor extends ResourceMonitor<SystemResourcesState> {
  private historyGeneration = 0;
  private freshDiskRequested = false;

  async refreshDisk(): Promise<void> {
    this.freshDiskRequested = true;
    try {
      await this.refresh();
    } finally {
      this.freshDiskRequested = false;
    }
  }

  protected async fetchData(gw: GatewayClient): Promise<SystemResourcesState> {
    const res = await gw.request(
      "system.resources.status",
      this.freshDiskRequested ? { refresh: true } : {},
    );
    if (!res.ok || !res.payload) {
      throw new Error(res.error?.message ?? "system.resources.status failed");
    }
    const payload = res.payload as SystemResourcesStatusPayload;

    return {
      available: payload.available,
      stale: payload.stale,
      snapshot: payload.snapshot,
      agentsRunning:
        typeof payload.agentsRunning === "number" && Number.isFinite(payload.agentsRunning)
          ? Math.max(0, Math.floor(payload.agentsRunning))
          : 0,
      diskSafeguard: payload.diskSafeguard ?? payload.snapshot?.diskSafeguard ?? null,
      diskTestOverride: payload.diskTestOverride ?? payload.snapshot?.diskTestOverride ?? null,
      safeMode: payload.safeMode ?? null,
      browser: payload.browser ?? null,
      governor: payload.governor ?? null,
      execReservations: payload.execReservations ?? null,
      recent: appendRingPoint(this.data?.recent ?? [], payload.snapshot),
      lastReceivedAtMs: Date.now(),
    };
  }

  protected onDataLoaded(
    data: SystemResourcesState,
    previous: SystemResourcesState | null,
    gw: GatewayClient,
  ): void {
    // The live status is already visible. Seed the five-minute graph in the
    // background only for a fresh baseline, so history latency never delays
    // the compact header indicator.
    if (previous?.snapshot || !data.snapshot) return;
    const generation = ++this.historyGeneration;
    void this.seedHistory(gw, generation);
  }

  private async seedHistory(gw: GatewayClient, generation: number): Promise<void> {
    try {
      const hist = await gw.request("system.resources.history", {
        fromMs: Date.now() - RECENT_RING_WINDOW_MS,
        resolution: 0,
      });
      if (generation !== this.historyGeneration || !hist.ok || !hist.payload) return;
      const history = ((hist.payload as HistorySamplesPayload).samples ?? []).map((sample) => ({
        atMs: sample.atMs,
        cpuPercent: sample.cpuPercent,
        memUsedBytes: sample.memUsedBytes,
        memLimitBytes: sample.memLimitBytes,
      }));
      this.updateData((current) => ({
        ...current,
        recent: mergeResourceHistory(history, current.recent),
      }));
    } catch {
      // History is optional. The ring still grows from live polls and events.
    }
  }

  protected eventNames(): string[] {
    return ["system.resources.pressure"];
  }

  protected applyEvent(
    current: SystemResourcesState | null,
    event: string,
    payload: unknown,
  ): SystemResourcesState | null {
    // No baseline yet -- nothing to merge into; the initial fetch (in flight
    // whenever we are subscribed) carries the new state anyway.
    if (!current) return null;
    if (event !== "system.resources.pressure") return null;
    const snapshot = (payload as Partial<SystemResourcesPressureEvent> | null)?.snapshot;
    if (!snapshot || typeof snapshot.atMs !== "number") return null;
    return {
      ...current,
      available: true,
      stale: false,
      snapshot,
      diskSafeguard: snapshot.diskSafeguard ?? current.diskSafeguard,
      diskTestOverride: snapshot.diskTestOverride ?? current.diskTestOverride,
      recent: appendRingPoint(current.recent, snapshot),
      lastReceivedAtMs: Date.now(),
    };
  }
}
