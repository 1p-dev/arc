import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveRequiredHomeDir } from "./home-dir.js";
import {
  entryThreshold,
  levelForFraction,
  PRESSURE_LEVELS,
  pressureLevelIndex,
  type PressureState,
  type PressureThresholds,
} from "./resource-pressure.js";
import { maintainResourceStore, type ResourceRetention } from "./resource-store.js";

const log = createSubsystemLogger("resource-monitor");

/**
 * Disk-space awareness for the resource monitor (#138 Phase 5).
 *
 * Disk exhaustion is a nastier incident class than OOM: a full disk does not
 * crash-loop, it silently breaks persistence (config writes, SQLite, the
 * transcripts, the pressure marker itself). This module measures the mounts
 * our growers live on, tracks a disk pressure state with its own thresholds,
 * attributes usage to the known state-dir growers, and reclaims space with
 * existing maintenance machinery before anyone is alerted.
 *
 * Display + alert only: the load governor's posture stays memory-driven.
 * Throttling on disk has no obvious safe lever (mirror of the CPU decision).
 *
 * FAIL-OPEN IS THE CONTRACT, same as the rest of the monitor: a statfs error
 * means "unknown", never "full"; an unknown reading reverts the state to ok.
 */

// ── Thresholds + state machine ───────────────────────────────────────────────

export const DEFAULT_DISK_THRESHOLDS: PressureThresholds = {
  elevated: 0.8,
  high: 0.9,
  critical: 0.95,
};

/**
 * Disk moves slowly and is sampled about once a minute, so the exit margin is
 * tighter than memory's and there is no slope escalation (a least-squares
 * slope over two points a minute apart is noise).
 */
const DISK_EXIT_MARGIN = 0.03;

export interface DiskPressureUpdate {
  state: PressureState;
  previous: PressureState;
  changed: boolean;
  /** Worst-mount used/total, null when nothing was measurable. */
  fraction: number | null;
}

export class DiskPressureTracker {
  private state: PressureState = "ok";
  private readonly thresholds: PressureThresholds;

  constructor(thresholds: Partial<PressureThresholds> = {}) {
    this.thresholds = { ...DEFAULT_DISK_THRESHOLDS, ...thresholds };
  }

  get current(): PressureState {
    return this.state;
  }

  update(fraction: number | null): DiskPressureUpdate {
    const previous = this.state;
    if (fraction === null) {
      // Nothing to measure against: fail open to "ok".
      this.state = "ok";
      return { state: this.state, previous, changed: this.state !== previous, fraction };
    }
    const target = levelForFraction(fraction, this.thresholds);
    if (pressureLevelIndex(target) > pressureLevelIndex(this.state)) {
      // Escalation is immediate.
      this.state = target;
    } else if (pressureLevelIndex(target) < pressureLevelIndex(this.state)) {
      // De-escalation: one level per sample, and only past the exit margin,
      // so a value oscillating around a boundary cannot flap the state.
      const exitBelow = entryThreshold(this.state, this.thresholds) - DISK_EXIT_MARGIN;
      if (fraction < exitBelow) {
        this.state = PRESSURE_LEVELS[pressureLevelIndex(this.state) - 1];
      }
    }
    return { state: this.state, previous, changed: this.state !== previous, fraction };
  }
}

// ── Hard low-disk safeguard ─────────────────────────────────────────────────

/** Stop agent-owned work once a watched mount has no more than 1% free. */
export const DISK_SAFEGUARD_ENTER_FREE_FRACTION = 0.01;

/** Require 5% free before agent-owned work may resume. */
export const DISK_SAFEGUARD_CLEAR_FREE_FRACTION = 0.05;

/** Consecutive fresh recovery samples required to release the latch. */
export const DISK_SAFEGUARD_CLEAR_SAMPLES = 2;

export interface DiskSafeguardStatus {
  active: boolean;
  episodeId: string | null;
  enteredAtMs: number | null;
  updatedAtMs: number | null;
  recoverySamples: number;
  triggerMounts: DiskMountSample[];
}

export interface DiskSafeguardUpdate {
  status: DiskSafeguardStatus;
  transition: "entered" | "cleared" | null;
  /** The affected episode, including on the update that clears it. */
  episodeId: string | null;
}

function freeFraction(mount: DiskMountSample): number | null {
  if (!Number.isFinite(mount.totalBytes) || !Number.isFinite(mount.freeBytes)) {
    return null;
  }
  if (mount.totalBytes <= 0) {
    return null;
  }
  return Math.min(Math.max(mount.freeBytes / mount.totalBytes, 0), 1);
}

/**
 * A fail-closed latch for the final 1% of watched persistent filesystems.
 *
 * Entry is immediate. Recovery requires two fresh samples where every
 * measured mount has at least 5% free and every mount observed when the latch
 * entered is still readable. An empty or partial sample therefore cannot
 * accidentally re-enable work while a full PVC is unavailable.
 */
export class DiskSafeguardTracker {
  private active = false;
  private episodeId: string | null = null;
  private enteredAtMs: number | null = null;
  private updatedAtMs: number | null = null;
  private recoverySamples = 0;
  private triggerMounts: DiskMountSample[] = [];
  private requiredMountPaths = new Set<string>();
  private episodeSequence = 0;

  get current(): DiskSafeguardStatus {
    return {
      active: this.active,
      episodeId: this.episodeId,
      enteredAtMs: this.enteredAtMs,
      updatedAtMs: this.updatedAtMs,
      recoverySamples: this.recoverySamples,
      triggerMounts: this.triggerMounts.map((mount) => ({ ...mount })),
    };
  }

  update(mounts: readonly DiskMountSample[], atMs: number): DiskSafeguardUpdate {
    this.updatedAtMs = atMs;

    if (!this.active) {
      const triggerMounts = mounts.filter((mount) => {
        const fraction = freeFraction(mount);
        return fraction !== null && fraction <= DISK_SAFEGUARD_ENTER_FREE_FRACTION;
      });
      if (triggerMounts.length === 0) {
        return { status: this.current, transition: null, episodeId: null };
      }

      this.active = true;
      this.enteredAtMs = atMs;
      this.episodeSequence += 1;
      this.episodeId = `disk-${atMs.toString(36)}-${this.episodeSequence.toString(36)}`;
      this.recoverySamples = 0;
      this.triggerMounts = triggerMounts.map((mount) => ({ ...mount }));
      this.requiredMountPaths = new Set(mounts.map((mount) => mount.path));
      return {
        status: this.current,
        transition: "entered",
        episodeId: this.episodeId,
      };
    }

    const activeEpisodeId = this.episodeId;
    const measuredPaths = new Set(mounts.map((mount) => mount.path));
    const allRequiredMountsReadable = [...this.requiredMountPaths].every((mountPath) =>
      measuredPaths.has(mountPath),
    );
    const everyMountRecovered =
      mounts.length > 0 &&
      mounts.every((mount) => {
        const fraction = freeFraction(mount);
        return fraction !== null && fraction >= DISK_SAFEGUARD_CLEAR_FREE_FRACTION;
      });

    if (allRequiredMountsReadable && everyMountRecovered) {
      this.recoverySamples += 1;
    } else {
      this.recoverySamples = 0;
    }

    if (this.recoverySamples < DISK_SAFEGUARD_CLEAR_SAMPLES) {
      return { status: this.current, transition: null, episodeId: activeEpisodeId };
    }

    this.active = false;
    this.episodeId = null;
    this.enteredAtMs = null;
    this.recoverySamples = 0;
    this.triggerMounts = [];
    this.requiredMountPaths.clear();
    return {
      status: this.current,
      transition: "cleared",
      episodeId: activeEpisodeId,
    };
  }
}

// ── statfs sampling ──────────────────────────────────────────────────────────

export interface DiskMountTarget {
  path: string;
  /** Short display name ("state", "workspace", or the configured path). */
  label: string;
}

export interface DiskMountSample {
  path: string;
  label: string;
  totalBytes: number;
  freeBytes: number;
  /** used/total. */
  fraction: number;
}

export interface DiskUsageEntry {
  label: string;
  path: string;
  bytes: number;
  /** True when the bounded walk hit its entry budget under this label. */
  truncated: boolean;
}

/** The snapshot's additive disk section (carried on `ResourceSnapshot.disk`). */
export interface DiskSnapshot {
  /** Disk pressure state (worst watched mount, own thresholds). */
  state: PressureState;
  /** When the statfs sample was taken; disk samples every Nth monitor tick. */
  atMs: number;
  /** Worst-mount used fraction, null when nothing was measurable. */
  fraction: number | null;
  mounts: DiskMountSample[];
  /** Grower attribution (bounded du over known state dirs), largest first. */
  attribution?: DiskUsageEntry[];
  attributionAtMs?: number;
  /** Last time the self-help maintenance pass ran, if it ever has. */
  selfHelpAtMs?: number;
}

export type StatfsFn = (targetPath: string) => Promise<{ totalBytes: number; freeBytes: number }>;

const defaultStatfs: StatfsFn = async (targetPath) => {
  const stats = await fs.promises.statfs(targetPath);
  const bsize = Number(stats.bsize);
  return {
    totalBytes: Number(stats.blocks) * bsize,
    // bavail (space available to unprivileged users) is what a write can
    // actually claim; bfree includes the root reserve.
    freeBytes: Number(stats.bavail) * bsize,
  };
};

/**
 * The workspace root deliberately lives under $HOME, not the state dir
 * (`plugin/src/openclaw-paths.ts` documents the exception) — on k8s the two
 * can be different PVC mounts, so it is a separate statfs target. Mirrors
 * `resolveDefaultAgentWorkspaceDir` in agents/workspace.ts (not imported:
 * infra must not depend on the agents layer).
 */
function resolveWorkspaceRoots(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string[] {
  try {
    const home = resolveRequiredHomeDir(env, homedir);
    const base = path.join(home, ".openclaw");
    const profile = env.OPENCLAW_PROFILE?.trim();
    const workspace =
      profile && profile.toLowerCase() !== "default"
        ? path.join(base, `workspace-${profile}`)
        : path.join(base, "workspace");
    // Per-agent workspaces live beside the default one.
    return [workspace, path.join(base, "workspaces")];
  } catch {
    return [];
  }
}

/**
 * Default watch list: the state-dir mount (where every grower lives), the
 * workspace root (potentially a different PVC), plus configured extras.
 * On tenant pods statfs is truthful ONLY on PVC-backed mounts; the container
 * root and emptyDirs report the NODE's disk — the plan documents this, and
 * the default list deliberately stays on our own mounts.
 */
export function resolveDefaultDiskTargets(extraPaths: readonly string[] = []): DiskMountTarget[] {
  const targets: DiskMountTarget[] = [{ path: resolveStateDir(), label: "state" }];
  for (const root of resolveWorkspaceRoots()) {
    targets.push({ path: root, label: "workspace" });
  }
  for (const extra of extraPaths) {
    targets.push({ path: extra, label: extra });
  }
  return targets;
}

/**
 * statfs every target, deduping targets that share a filesystem (fs.stat dev
 * id; the state dir and workspace usually share one mount outside k8s).
 * Per-target fail-open: a missing path or a statfs error drops that target
 * from the sample — unknown, never "full".
 */
export async function sampleDiskMounts(
  targets: readonly DiskMountTarget[],
  statfs: StatfsFn = defaultStatfs,
): Promise<DiskMountSample[]> {
  const samples: DiskMountSample[] = [];
  const seenDevices = new Set<string>();
  for (const target of targets) {
    try {
      const stat = await fs.promises.stat(target.path);
      // dev is 0 on platforms that cannot report a device id — skip dedupe.
      const deviceKey = stat.dev ? String(stat.dev) : null;
      if (deviceKey && seenDevices.has(deviceKey)) {
        continue;
      }
      const { totalBytes, freeBytes } = await statfs(target.path);
      if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes) || totalBytes <= 0) {
        continue;
      }
      if (deviceKey) {
        seenDevices.add(deviceKey);
      }
      const boundedFree = Math.min(Math.max(freeBytes, 0), totalBytes);
      samples.push({
        path: target.path,
        label: target.label,
        totalBytes,
        freeBytes: boundedFree,
        fraction: (totalBytes - boundedFree) / totalBytes,
      });
    } catch {
      // Fail open: this target reads as unknown for this sample.
    }
  }
  return samples;
}

export function worstDiskFraction(mounts: readonly DiskMountSample[]): number | null {
  let worst: number | null = null;
  for (const mount of mounts) {
    if (worst === null || mount.fraction > worst) {
      worst = mount.fraction;
    }
  }
  return worst;
}

// ── Attribution (bounded du over the known growers) ─────────────────────────

/**
 * "Disk is 93% full" is useless without "of which media is 2.1 GiB". The walk
 * is bounded by a shared entry budget AND a wall-clock deadline and targets
 * ONLY the known state-dir growers — never a full-filesystem scan. Both
 * bounds flag truncation on the affected labels; the budget is spent in
 * target order, so on a huge tenant later labels read as truncated partials
 * rather than the walk running unbounded.
 */
const DEFAULT_ATTRIBUTION_ENTRY_BUDGET = 50_000;
const DEFAULT_ATTRIBUTION_TIME_BUDGET_MS = 20_000;
/** Above the default target count, so no label is ever silently dropped. */
const ATTRIBUTION_TOP_N = 12;

export interface DiskAttributionTarget {
  label: string;
  paths: string[];
}

export function resolveDefaultAttributionTargets(
  stateDir: string = resolveStateDir(),
): DiskAttributionTarget[] {
  return [
    // Transcripts + session stores per agent.
    { label: "sessions", paths: [path.join(stateDir, "agents")] },
    { label: "media", paths: [path.join(stateDir, "media")] },
    { label: "jobs", paths: [path.join(stateDir, "jobs")] },
    { label: "resource-monitor", paths: [path.join(stateDir, "resource-monitor")] },
    // Cron actually resolves through CONFIG_DIR, which equals the state dir
    // in every real deployment (both honour OPENCLAW_STATE_DIR).
    { label: "cron", paths: [path.join(stateDir, "cron")] },
    { label: "logs", paths: [path.join(stateDir, "logs")] },
    { label: "memory", paths: [path.join(stateDir, "memory")] },
    {
      label: "databases",
      paths: ["sessions.db", "routing.db", "providers.db"].flatMap((name) => [
        path.join(stateDir, name),
        path.join(stateDir, `${name}-wal`),
        path.join(stateDir, `${name}-shm`),
      ]),
    },
    { label: "workspace", paths: resolveWorkspaceRoots() },
  ];
}

/** Iterative, symlink-skipping byte sum with shared entry + time budgets. */
async function sizeOfPathBounded(
  rootPath: string,
  budget: { entries: number; deadlineMs: number },
): Promise<{ bytes: number; truncated: boolean }> {
  let bytes = 0;
  let truncated = false;
  const stack: string[] = [rootPath];
  while (stack.length > 0) {
    if (budget.entries <= 0 || Date.now() > budget.deadlineMs) {
      truncated = true;
      break;
    }
    budget.entries -= 1;
    const current = stack.pop() as string;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(current);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isFile()) {
      bytes += stat.size;
      continue;
    }
    if (!stat.isDirectory()) {
      continue;
    }
    let names: string[];
    try {
      names = await fs.promises.readdir(current);
    } catch {
      continue;
    }
    for (const name of names) {
      stack.push(path.join(current, name));
    }
  }
  return { bytes, truncated };
}

/**
 * Per-agent workspaces are `<stateDir>/workspace-<agentId>` (agent-scope.ts)
 * while plugin-managed ones live under `~/.openclaw/workspaces` — the static
 * target list covers the latter; this expands the former at walk time. The
 * classic disk growers (cloned repos, downloads, node_modules) live here, so
 * missing them would misdirect every cleanup.
 */
async function expandWorkspaceTarget(
  targets: DiskAttributionTarget[],
  stateDir: string,
): Promise<void> {
  const workspace = targets.find((target) => target.label === "workspace");
  if (!workspace) {
    return;
  }
  let names: string[] = [];
  try {
    names = await fs.promises.readdir(stateDir);
  } catch {
    return;
  }
  const known = new Set(workspace.paths.map((p) => path.resolve(p)));
  for (const name of names) {
    if (!name.startsWith("workspace")) {
      continue;
    }
    const candidate = path.resolve(stateDir, name);
    if (!known.has(candidate)) {
      known.add(candidate);
      workspace.paths.push(candidate);
    }
  }
}

export async function measureDiskAttribution(opts?: {
  stateDir?: string;
  targets?: DiskAttributionTarget[];
  entryBudget?: number;
  timeBudgetMs?: number;
  topN?: number;
}): Promise<DiskUsageEntry[]> {
  const stateDir = opts?.stateDir ?? resolveStateDir();
  const targets = opts?.targets ?? resolveDefaultAttributionTargets(stateDir);
  if (!opts?.targets) {
    await expandWorkspaceTarget(targets, stateDir);
  }
  const budget = {
    entries: opts?.entryBudget ?? DEFAULT_ATTRIBUTION_ENTRY_BUDGET,
    deadlineMs: Date.now() + (opts?.timeBudgetMs ?? DEFAULT_ATTRIBUTION_TIME_BUDGET_MS),
  };
  const entries: DiskUsageEntry[] = [];
  for (const target of targets) {
    let bytes = 0;
    let truncated = false;
    for (const targetPath of target.paths) {
      const result = await sizeOfPathBounded(targetPath, budget);
      bytes += result.bytes;
      truncated = truncated || result.truncated;
    }
    if (bytes > 0 || truncated) {
      entries.push({ label: target.label, path: target.paths[0] ?? "", bytes, truncated });
    }
  }
  entries.sort((a, b) => b.bytes - a.bytes);
  return entries.slice(0, opts?.topN ?? ATTRIBUTION_TOP_N);
}

// ── Self-help maintenance pass ───────────────────────────────────────────────

export interface DiskSelfHelpResult {
  ranAtMs: number;
  /** Rows pruned from the resource history store (rollup + retention). */
  historyPruned: number;
  /** Cron run-log files that shrank in the sweep. */
  cronLogsPruned: number;
  /** Whether the sessions.db WAL checkpoint ran. */
  sessionsWalCheckpointed: boolean;
  errors: string[];
}

/**
 * Reclaim space with machinery that already exists BEFORE anyone is alerted:
 * history rollup/retention (incl. its WAL truncate), a cron run-log sweep,
 * and a sessions.db WAL checkpoint. All levers are bounded and delete nothing
 * a retention policy has not already condemned — anything more aggressive is
 * the resource-guard agent's cooperative job, not the monitor's.
 *
 * Never throws; every lever is individually guarded.
 */
export async function runDiskSelfHelp(opts: {
  nowMs: number;
  retention?: Partial<ResourceRetention>;
  /** Test seam; the default store path is skipped under vitest (hermeticity). */
  cronStorePath?: string;
}): Promise<DiskSelfHelpResult> {
  const errors: string[] = [];
  let historyPruned = 0;
  let cronLogsPruned = 0;
  let sessionsWalCheckpointed = false;
  try {
    const result = maintainResourceStore({ nowMs: opts.nowMs, retention: opts.retention });
    historyPruned = result.pruned;
  } catch (err) {
    errors.push(`history: ${String(err)}`);
  }
  try {
    // Dynamic imports keep infra decoupled from the cron/session layers at
    // module load; the pass runs rarely and only under pressure. Same
    // contract as the clean-shutdown sentinel: implicit real paths are
    // guarded under vitest, an explicit path is the deliberate test seam.
    if (opts.cronStorePath || !process.env.VITEST) {
      const { pruneAllCronRunLogs } = await import("../cron/run-log.js");
      cronLogsPruned = await pruneAllCronRunLogs(
        opts.cronStorePath ? { storePath: opts.cronStorePath } : undefined,
      );
    }
  } catch (err) {
    errors.push(`cron-logs: ${String(err)}`);
  }
  try {
    const { checkpointSessionsDbWal } = await import("../config/sessions/sessions-db.js");
    sessionsWalCheckpointed = checkpointSessionsDbWal();
  } catch (err) {
    errors.push(`sessions-wal: ${String(err)}`);
  }
  if (errors.length > 0) {
    log.warn(`disk self-help pass had failures: ${errors.join("; ")}`);
  }
  return {
    ranAtMs: opts.nowMs,
    historyPruned,
    cronLogsPruned,
    sessionsWalCheckpointed,
    errors,
  };
}
