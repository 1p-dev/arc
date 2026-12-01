import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolvePlayerOneConfigHome } from "../canon/paths.js";
import { resolveStateDir } from "../config/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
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
    const allRequiredMountsReadable = [...this.requiredMountPaths].every((mountPath) => measuredPaths.has(mountPath));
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
  /**
   * True when this mount is the same filesystem as `/`, so the space we cannot
   * attribute genuinely includes the operating system and everything else on
   * the box. False on a dedicated data volume (a tenant PVC, a second disk),
   * where the OS lives elsewhere and calling the remainder "system" sends
   * people hunting on the wrong filesystem. Omitted by older runtimes, which
   * the UI must read as "unknown", never as "yes".
   */
  sharesRootFilesystem?: boolean;
  /**
   * Blocks the filesystem holds back from unprivileged writers (ext4 reserves
   * ~5% by default so root can still act on a full disk). Real capacity, but
   * nobody's files: 12.4 GB on a 242 GB host, and without this it hides inside
   * the unattributed remainder and reads as unexplained usage. Omitted when
   * the platform cannot report it.
   */
  reservedBytes?: number;
}

export interface DiskUsageEntry {
  label: string;
  path: string;
  bytes: number;
  /** True when the bounded walk hit its entry budget under this label. */
  truncated: boolean;
  /**
   * True when the walk was denied a path it is not permitted to read, so this
   * label can never be sized by us. Distinct from `truncated`, which means
   * "ran out of budget, try again": an unreadable label will read zero forever,
   * and the UI must say so rather than showing a misleading 0 B.
   */
  unreadable?: boolean;
  /**
   * Largest contributors inside this label, so an operator can see WHICH
   * workspace or tool is filling the disk rather than only that "workspace" is
   * big. Present for container categories only; the bar stays one segment per
   * label and the UI reveals these on demand.
   */
  children?: DiskUsageChild[];
}

export interface DiskUsageChild {
  name: string;
  bytes: number;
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

export type StatfsFn = (targetPath: string) => Promise<{
  totalBytes: number;
  freeBytes: number;
  /** total - free-to-root, i.e. the filesystem's own reserve. Optional so a
   *  test seam can stay a two-field stub. */
  reservedBytes?: number;
}>;

const defaultStatfs: StatfsFn = async (targetPath) => {
  const stats = await fs.promises.statfs(targetPath);
  const bsize = stats.bsize;
  return {
    totalBytes: stats.blocks * bsize,
    // bavail (space available to unprivileged users) is what a write can
    // actually claim; bfree includes the root reserve.
    freeBytes: stats.bavail * bsize,
    reservedBytes: Math.max(0, (stats.bfree - stats.bavail) * bsize),
  };
};

/**
 * The canon's config home, which on k8s holds the workspaces and the skill
 * trees while the state dir holds transcripts and databases. Both are ours and
 * both can be large, so both are measured. Null when $HOME cannot be resolved
 * at all, which is a fail-open "unknown", never an error.
 */
function resolvePlayerOneHome(env: NodeJS.ProcessEnv = process.env, homedir: () => string = os.homedir): string | null {
  try {
    return resolvePlayerOneConfigHome(env, homedir);
  } catch {
    return null;
  }
}

/**
 * The workspace root deliberately lives under $HOME, not the state dir
 * (`src/canon/paths.ts` documents the exception) — on k8s the two
 * can be different PVC mounts, so it is a separate statfs target. It agrees
 * with `resolveDefaultAgentWorkspaceDir` in agents/workspace.ts because both
 * now hang off the canon's config home, not because this file copies it:
 * infra must not depend on the agents layer.
 */
function resolveWorkspaceRoots(env: NodeJS.ProcessEnv = process.env, homedir: () => string = os.homedir): string[] {
  const base = resolvePlayerOneHome(env, homedir);
  if (base === null) {
    return [];
  }
  const profile = env.PLAYER_ONE_PROFILE?.trim();
  const workspace =
    profile && profile.toLowerCase() !== "default"
      ? path.join(base, `workspace-${profile}`)
      : path.join(base, "workspace");
  // Per-agent workspaces live beside the default one.
  return [workspace, path.join(base, "workspaces")];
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
  // Which device is `/`? That single question decides whether a mount's
  // unattributed remainder contains the OS, and it answers correctly on bare
  // metal, Docker and Kubernetes alike -- no platform sniffing. Unreadable
  // means unknown, and the UI then declines to claim the space is the system.
  let rootDevice: number | null = null;
  try {
    rootDevice = (await fs.promises.stat(path.parse(process.cwd()).root || "/")).dev;
  } catch {
    rootDevice = null;
  }
  for (const target of targets) {
    try {
      const stat = await fs.promises.stat(target.path);
      // dev is 0 on platforms that cannot report a device id — skip dedupe.
      const deviceKey = stat.dev ? String(stat.dev) : null;
      if (deviceKey && seenDevices.has(deviceKey)) {
        continue;
      }
      const { totalBytes, freeBytes, reservedBytes } = await statfs(target.path);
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
        ...(rootDevice !== null && stat.dev ? { sharesRootFilesystem: stat.dev === rootDevice } : {}),
        ...(typeof reservedBytes === "number" && Number.isFinite(reservedBytes) && reservedBytes > 0
          ? { reservedBytes: Math.min(reservedBytes, totalBytes) }
          : {}),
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
 * "Disk is 93% full" is useless without "of which media is 2.1 GiB", and an
 * incomplete category list is worse than useless: the UI subtracts these
 * entries from the used figure and presents the difference as "System", so
 * every byte we fail to measure is not merely missing — it is actively
 * relabelled as the machine's own files. Two rules keep that honest, and both
 * were learned from the same 20 GB tenant PVC where 14 of 18.9 used GB was
 * presented that way.
 *
 * COVERAGE IS DERIVED, NEVER HAND-LISTED. Every child of the state dir and of
 * the Player One home is a target, discovered per walk, so a directory added in
 * a later release is attributed the day it appears. The previous hand-kept
 * leaf list had drifted: `runtime-principals` (3.9 GB of the retired per-agent users' homes),
 * `tools` (3.1 GB of dotnet/npm/uv caches) and `browser` were never named at
 * all, and no one notices, because the bytes do not vanish — they quietly
 * reappear as "System".
 *
 * THE BUDGET IS SHARED ROUND-ROBIN, NEVER FIRST-COME. The walk stays bounded
 * by an entry budget AND a wall-clock deadline — it must never degrade into a
 * full-filesystem scan — but spending those bounds in target order starves
 * whatever sorts last. On that tenant the workspaces tree (359,786 entries)
 * was measured last and reported 2.2 GB of its real 7.7 GB, with the budget
 * exhausted and three quarters of the time budget still unused. Interleaving
 * gives every target equal progress, and a target that finishes early hands
 * its remaining share back to the rest.
 */
/**
 * The two bounds are deliberately matched to each other and to the caller.
 * A tenant PVC walks at roughly 10k entries/second, so 150k entries and 15
 * seconds land together: neither bound is the one that always bites, which is
 * what made the old pairing misleading (the entry budget was exhausted with
 * three quarters of the time budget unused, so the walk looked time-bounded
 * while it was really starving on entries). Both sit inside the 30-second
 * whole-disk-sample deadline in resource-monitor.ts, which also has to cover
 * statfs, the self-help pass and a re-measure — raise either bound only with
 * that ceiling in hand. Attribution is cached on a 10-minute (pressure) /
 * 30-minute (healthy) TTL, so this cost is paid rarely, never per tick.
 */
const DEFAULT_ATTRIBUTION_ENTRY_BUDGET = 150_000;
const DEFAULT_ATTRIBUTION_TIME_BUDGET_MS = 15_000;
/** Entries walked per target per round: large enough that the round-robin
 *  bookkeeping stays noise, small enough to keep the interleave fair. */
const ATTRIBUTION_ROUND_CHUNK = 64;
/**
 * Ceiling on paths held across every walk at once, which is what actually
 * bounds this module's memory. The entry budget only limits how many paths we
 * POP; a single directory with a million children pushes a million strings
 * before any of them is counted, so without this the walk could outgrow the
 * heap it is supposed to be protecting. At roughly 120 bytes per path string
 * this caps the pending set near 6 MB, and hitting it marks the affected
 * label truncated exactly like exhausting the entry budget does.
 */
const ATTRIBUTION_MAX_PENDING = 50_000;
/**
 * Ceiling on cached directory summaries retained between attribution cycles.
 * Past this cap, directories are still measured normally on each cycle; they
 * simply are not retained in the mtime cache, keeping memory bounded even on
 * pathological trees with hundreds of thousands of tiny folders.
 */
const ATTRIBUTION_MAX_CACHED_DIRS = 50_000;
/**
 * A folder whose mtime is within this window of when we read it may share its
 * timestamp with a same-tick write (git's "racily clean" rule), so the next
 * cycle re-reads it once before trusting its cached direct bytes.
 */
const ATTRIBUTION_RACY_WINDOW_MS = 2_000;
/**
 * Unchanged directories whose direct files may grow in place (without moving
 * the parent directory's mtime) are reverified slowly in bounded slices once
 * older than this interval.
 */
const ATTRIBUTION_REVERIFY_INTERVAL_MS = 6 * 60 * 60 * 1000;
const ATTRIBUTION_MAX_REVERIFY_PER_PASS = 64;

/** Filesystem work counters for attribution tests and probes. */
export const diskAttributionCounters = {
  lstats: 0,
  folderReads: 0,
  cacheHits: 0,
};

export function resetDiskAttributionCountersForTests(): void {
  diskAttributionCounters.lstats = 0;
  diskAttributionCounters.folderReads = 0;
  diskAttributionCounters.cacheHits = 0;
}
/**
 * Categories that are containers of independently interesting things: the
 * operator wants "which workspace", not "workspaces are big". Each child is
 * walked as its own unit, which also means the round-robin budget is shared
 * between them rather than spent on whichever sorted first.
 */
const CONTAINER_DIR_NAMES = new Set(["workspaces", "tools", "agents"]);
/** Children reported per container category. */
const ATTRIBUTION_CHILD_TOP_N = 6;
/**
 * Ceiling on walk units a single container may contribute. The split exists to
 * name the big contributors, and it costs one walk object plus one queued path
 * each; a directory with a pathological number of children would otherwise
 * turn a bounded walk into a large allocation before a single byte is counted.
 * Past the cap the remainder is walked as one unnamed unit, so the bytes are
 * still counted -- only the drill-down is trimmed.
 */
const ATTRIBUTION_MAX_CHILD_UNITS = 256;

/** Segments the UI draws before the tail folds into `other`. The fold is what
 *  keeps the measured total intact — a dropped entry would land back in the
 *  unattributed remainder, re-inflating the exact number this module exists
 *  to shrink. */
const ATTRIBUTION_TOP_N = 12;

export interface DiskAttributionTarget {
  label: string;
  paths: string[];
}

/** One independently-walked unit. A plain category has exactly one; a
 *  container category has one per child, which is what produces the
 *  drill-down AND stops one huge child starving its siblings. */
interface WalkUnit {
  paths: string[];
  childName?: string;
}

/**
 * Split a container category into per-child units. `workspaces/`, `tools/` and
 * `agents/` hold separately-interesting things, so their children are named:
 * an operator asking "what is filling my disk" wants "the player-one
 * workspace", not "workspaces". A per-agent workspace path (`workspace-<id>`)
 * is itself one child; the singular default workspace is "default".
 */
async function resolveWalkUnits(target: DiskAttributionTarget): Promise<WalkUnit[]> {
  const units: WalkUnit[] = [];
  let expandedAny = false;
  for (const targetPath of target.paths) {
    const base = path.basename(targetPath);
    if (CONTAINER_DIR_NAMES.has(base)) {
      let children: fs.Dirent[] = [];
      try {
        children = await fs.promises.readdir(targetPath, { withFileTypes: true });
      } catch {
        units.push({ paths: [targetPath] });
        continue;
      }
      expandedAny = true;
      const named = children.filter((child) => !child.isSymbolicLink());
      for (const child of named.slice(0, ATTRIBUTION_MAX_CHILD_UNITS)) {
        units.push({ paths: [path.join(targetPath, child.name)], childName: child.name });
      }
      const overflow = named.slice(ATTRIBUTION_MAX_CHILD_UNITS);
      if (overflow.length > 0) {
        units.push({ paths: overflow.map((child) => path.join(targetPath, child.name)) });
      }
      continue;
    }
    if (target.label === "workspace") {
      // `<stateDir>/workspace-<id>` and the singular default workspace.
      const childName = base.startsWith("workspace-") ? base.slice("workspace-".length) : "default";
      units.push({ paths: [targetPath], childName });
      expandedAny = true;
      continue;
    }
    units.push({ paths: [targetPath] });
  }
  if (units.length === 0) {
    return [{ paths: [...target.paths] }];
  }
  // A category we did not expand keeps its original single-unit shape so it
  // reports no children rather than a meaningless one-entry drill-down.
  return expandedAny ? units : [{ paths: [...target.paths] }];
}

/** Children whose directory name is not the label we want to show. Everything
 *  else keeps its own name, which is precisely why coverage cannot drift. */
const ATTRIBUTION_LABEL_BY_NAME: Record<string, string> = {
  agents: "sessions",
};

/**
 * Label for one child of a measured root. Directory families collapse to a
 * single label: per-agent workspaces are `workspace-<id>` (agent-scope.ts)
 * plus `workspaces/`, and the skill trees are `skills`, `skill-data`,
 * `custom-skills` and the per-scope `skills-*` snapshots.
 */
function attributionLabelFor(name: string, isDirectory: boolean): string {
  if (!isDirectory) {
    // Loose files at a root: the SQLite set (and its sidecars) is a category
    // operators recognise, logs join the log directory, the rest is noise
    // that still has to be counted somewhere.
    if (/\.db(-wal|-shm)?$/.test(name)) {
      return "databases";
    }
    if (name.endsWith(".log")) {
      return "logs";
    }
    return "other";
  }
  const known = ATTRIBUTION_LABEL_BY_NAME[name];
  if (known) {
    return known;
  }
  if (name.startsWith("workspace")) {
    return "workspace";
  }
  // Substring, not prefix: the family is `skills`, `skill-data`, the per-scope
  // `skills-*` snapshots AND `custom-skills`, which a prefix rule misses.
  if (name.includes("skill")) {
    return "skills";
  }
  return name;
}

/**
 * The implicit Player One home is skipped under vitest so a unit test never
 * walks the developer's real tree; an explicit home is the deliberate seam.
 * Same hermeticity contract as the self-help pass below.
 */
function defaultAttributionHome(): string | null {
  return process.env.VITEST ? null : resolvePlayerOneHome();
}

/**
 * Discover every target on our own mounts by enumerating the roots one level
 * deep and labelling each child. A child of both roots (`jobs` and `agents`
 * exist under each) merges into one label, and a symlinked child is skipped
 * so a link into another tree cannot double-count.
 */
export async function resolveDefaultAttributionTargets(
  stateDir: string = resolveStateDir(),
  playerOneHome: string | null = defaultAttributionHome(),
): Promise<DiskAttributionTarget[]> {
  const byLabel = new Map<string, string[]>();
  const seen = new Set<string>();
  const roots = playerOneHome === null ? [stateDir] : [stateDir, playerOneHome];
  for (const root of roots) {
    let children: fs.Dirent[];
    try {
      children = await fs.promises.readdir(root, { withFileTypes: true });
    } catch {
      // A root that does not exist on this deployment reads as unknown, not
      // as empty: the remainder still accounts for whatever lives there.
      continue;
    }
    for (const child of children) {
      if (child.isSymbolicLink()) {
        continue;
      }
      const childPath = path.resolve(root, child.name);
      if (seen.has(childPath)) {
        continue;
      }
      seen.add(childPath);
      const label = attributionLabelFor(child.name, child.isDirectory());
      const paths = byLabel.get(label);
      if (paths) {
        paths.push(childPath);
      } else {
        byLabel.set(label, [childPath]);
      }
    }
  }
  return [...byLabel].map(([label, paths]) => ({ label, paths }));
}

interface WalkBudget {
  /** Paths left to pop. */
  entries: number;
  deadlineMs: number;
  /** Paths currently queued across every walk (see ATTRIBUTION_MAX_PENDING). */
  pending: number;
  /** Ceiling on `pending`; the bound that actually caps heap use. */
  maxPending: number;
  /** Remaining unchanged-dir reverifications allowed in this pass. */
  reverifyRemaining: number;
  /** Wall-clock timestamp for racy-window and reverify checks. */
  nowMs: number;
  /** Racy mtime window in ms (injectable for tests). */
  racyWindowMs: number;
  /** Reverify interval in ms (injectable for tests). */
  reverifyIntervalMs: number;
  /** Remaining global cached-dir slots across all units in this sampler. */
  cachedDirsCount: number;
  maxCachedDirs: number;
}

interface CachedAttributionDir {
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  readAt: number;
  directBytes: number;
  subdirs: string[];
}

interface PendingDirFiles {
  dir: string;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  files: string[];
  index: number;
  directBytes: number;
  subdirs: string[];
  unreadable: boolean;
  overflowed: boolean;
}

interface UnitTotals {
  bytes: number;
  truncated: boolean;
  unreadable: boolean;
}

interface TargetWalk {
  unitKey: string;
  label: string;
  /** Set when this walk is one contributor inside a container category. */
  childName?: string;
  firstPath: string;
  rootPaths: string[];
  /** Remaining paths to stat/expand. Non-empty when a bound landed mid-cycle. */
  stack: string[];
  /** In-progress direct-file sizing for a directory interrupted by budget. */
  pendingFiles: PendingDirFiles | null;
  /** Accumulated bytes in the current cycle. */
  cycleBytes: number;
  /** Set when the pending ceiling forced us to drop children unmeasured. */
  overflowed: boolean;
  /** Set when the walk was denied a path it is not permitted to read. */
  unreadable: boolean;
  /** True while a cycle is mid-walk; false once finished (ready for next cycle). */
  inCycle: boolean;
  /** Directories seen in the current cycle, used to prune vanished dirs on finish. */
  visitedDirs: Set<string>;
  /** Per-directory mtime cache for this unit across cycles. */
  dirs: Map<string, CachedAttributionDir>;
  /** Last completed cycle's totals, kept stable while a refresh cycle runs. */
  completedTotals: UnitTotals | null;
}

function isAttributionDirRacy(readAt: number, mtimeMs: number, ctimeMs: number, racyWindowMs: number): boolean {
  return readAt - Math.max(mtimeMs, ctimeMs) < racyWindowMs;
}

/**
 * A path we are not allowed to read is the one failure that must not be
 * silent. On a tenant that still has the retired `runtime-principals/homes`, it
 * is root-owned 711 with per-principal `drwx------` homes, so the runtime's own
 * user can never size it — 3.9 GB on the instance that prompted this work. Swallowing that made
 * the label vanish entirely and moved its bytes into the residual, where they
 * read as the machine's own files. Reporting the label at zero AND truncated
 * is honest: we know it is there, we know we cannot measure it, and the UI's
 * `+` marker says exactly that.
 *
 * Only permission errors count. A vanished temp file mid-walk is ordinary.
 */
function noteWalkReadFailure(walk: TargetWalk, err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") {
    walk.unreadable = true;
    return true;
  }
  return false;
}

function walkPendingCount(walk: TargetWalk): number {
  const pendingFiles = walk.pendingFiles ? walk.pendingFiles.files.length - walk.pendingFiles.index : 0;
  return walk.stack.length + pendingFiles;
}

function startNewUnitCycle(walk: TargetWalk): void {
  walk.stack = [...walk.rootPaths];
  walk.pendingFiles = null;
  walk.cycleBytes = 0;
  walk.overflowed = false;
  walk.unreadable = false;
  walk.inCycle = true;
  walk.visitedDirs.clear();
}

function finalizeUnitCycle(walk: TargetWalk, budget: WalkBudget): void {
  for (const cachedDir of walk.dirs.keys()) {
    if (!walk.visitedDirs.has(cachedDir)) {
      walk.dirs.delete(cachedDir);
      budget.cachedDirsCount = Math.max(0, budget.cachedDirsCount - 1);
    }
  }
  walk.visitedDirs.clear();
  walk.inCycle = false;
  walk.completedTotals = {
    bytes: walk.cycleBytes,
    truncated: walk.overflowed || walk.unreadable,
    unreadable: walk.unreadable,
  };
}

function cacheDirSummary(
  walk: TargetWalk,
  dir: string,
  entry: CachedAttributionDir,
  budget: WalkBudget,
): void {
  if (walk.dirs.has(dir)) {
    walk.dirs.set(dir, entry);
    return;
  }
  if (budget.cachedDirsCount < budget.maxCachedDirs) {
    walk.dirs.set(dir, entry);
    budget.cachedDirsCount += 1;
  }
}

function pushStackBounded(walk: TargetWalk, paths: readonly string[], budget: WalkBudget): boolean {
  let overflowed = false;
  for (const childPath of paths) {
    if (budget.pending >= budget.maxPending) {
      walk.overflowed = true;
      overflowed = true;
      break;
    }
    walk.stack.push(childPath);
    budget.pending += 1;
  }
  return overflowed;
}

/** One unit of budget: size a pending file from an open dir, or pop a path from stack.
 *  Symlinks are skipped so a link cannot double-count another target. */
async function stepWalk(walk: TargetWalk, budget: WalkBudget): Promise<void> {
  if (walk.pendingFiles) {
    const active = walk.pendingFiles;
    const filePath = active.files[active.index];
    active.index += 1;
    budget.pending = Math.max(0, budget.pending - 1);
    if (filePath !== undefined) {
      diskAttributionCounters.lstats += 1;
      try {
        const stat = await fs.promises.lstat(filePath);
        if (!stat.isSymbolicLink() && stat.isFile()) {
          active.directBytes += stat.size;
          walk.cycleBytes += stat.size;
        }
      } catch (err) {
        if (noteWalkReadFailure(walk, err)) {
          active.unreadable = true;
        }
      }
    }
    if (active.index >= active.files.length) {
      walk.pendingFiles = null;
      if (!active.unreadable && !active.overflowed) {
        cacheDirSummary(
          walk,
          active.dir,
          {
            ino: active.ino,
            mtimeMs: active.mtimeMs,
            ctimeMs: active.ctimeMs,
            readAt: budget.nowMs,
            directBytes: active.directBytes,
            subdirs: active.subdirs,
          },
          budget,
        );
      } else if (walk.dirs.delete(active.dir)) {
        budget.cachedDirsCount = Math.max(0, budget.cachedDirsCount - 1);
      }
    }
    return;
  }

  const current = walk.stack.pop();
  if (current === undefined) {
    return;
  }
  budget.pending = Math.max(0, budget.pending - 1);
  let stat: fs.Stats;
  diskAttributionCounters.lstats += 1;
  try {
    stat = await fs.promises.lstat(current);
  } catch (err) {
    noteWalkReadFailure(walk, err);
    return;
  }
  if (stat.isSymbolicLink()) {
    return;
  }
  if (stat.isFile()) {
    walk.cycleBytes += stat.size;
    return;
  }
  if (!stat.isDirectory()) {
    return;
  }

  walk.visitedDirs.add(current);
  const cached = walk.dirs.get(current);
  const cacheMatches =
    cached !== undefined &&
    cached.ino === stat.ino &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.ctimeMs === stat.ctimeMs &&
    !isAttributionDirRacy(cached.readAt, stat.mtimeMs, stat.ctimeMs, budget.racyWindowMs);
  const needsReverify =
    cacheMatches &&
    budget.reverifyRemaining > 0 &&
    budget.reverifyIntervalMs > 0 &&
    budget.nowMs - cached.readAt >= budget.reverifyIntervalMs;

  if (cacheMatches && !needsReverify) {
    diskAttributionCounters.cacheHits += 1;
    walk.cycleBytes += cached.directBytes;
    pushStackBounded(walk, cached.subdirs, budget);
    return;
  }
  if (needsReverify) {
    budget.reverifyRemaining -= 1;
  }

  let dirents: fs.Dirent[];
  diskAttributionCounters.folderReads += 1;
  try {
    dirents = await fs.promises.readdir(current, { withFileTypes: true });
  } catch (err) {
    noteWalkReadFailure(walk, err);
    if (walk.dirs.delete(current)) {
      budget.cachedDirsCount = Math.max(0, budget.cachedDirsCount - 1);
    }
    return;
  }

  const subdirs: string[] = [];
  const files: string[] = [];
  let overflowed = false;
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) {
      continue;
    }
    if (budget.pending >= budget.maxPending) {
      // Refusing the push is what keeps the heap bounded; the label goes out
      // marked truncated so the UI never presents a partial size as final.
      walk.overflowed = true;
      overflowed = true;
      break;
    }
    const childPath = path.join(current, dirent.name);
    if (dirent.isDirectory()) {
      subdirs.push(childPath);
      walk.stack.push(childPath);
      budget.pending += 1;
    } else if (dirent.isFile()) {
      files.push(childPath);
      budget.pending += 1;
    } else if (
      !dirent.isBlockDevice() &&
      !dirent.isCharacterDevice() &&
      !dirent.isFIFO() &&
      !dirent.isSocket()
    ) {
      // Filesystems returning DT_UNKNOWN: classify via lstat on the pending path.
      diskAttributionCounters.lstats += 1;
      try {
        const childStat = await fs.promises.lstat(childPath);
        if (childStat.isSymbolicLink()) {
          continue;
        }
        if (childStat.isDirectory()) {
          subdirs.push(childPath);
          walk.stack.push(childPath);
          budget.pending += 1;
        } else if (childStat.isFile()) {
          files.push(childPath);
          budget.pending += 1;
        }
      } catch (err) {
        noteWalkReadFailure(walk, err);
      }
    }
  }

  if (files.length === 0) {
    if (!overflowed) {
      cacheDirSummary(
        walk,
        current,
        {
          ino: stat.ino,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          readAt: budget.nowMs,
          directBytes: 0,
          subdirs,
        },
        budget,
      );
    } else if (walk.dirs.delete(current)) {
      budget.cachedDirsCount = Math.max(0, budget.cachedDirsCount - 1);
    }
    return;
  }

  walk.pendingFiles = {
    dir: current,
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    files,
    index: 0,
    directBytes: 0,
    subdirs,
    unreadable: false,
    overflowed,
  };
}

function unitHasWork(walk: TargetWalk): boolean {
  return walk.stack.length > 0 || walk.pendingFiles !== null;
}

function unitTotalsForReport(walk: TargetWalk): UnitTotals {
  if (!walk.inCycle && walk.completedTotals) {
    return walk.completedTotals;
  }
  if (walk.completedTotals) {
    return walk.completedTotals;
  }
  return {
    bytes: walk.cycleBytes,
    truncated: true,
    unreadable: walk.unreadable,
  };
}

function aggregateAttributionEntries(walks: readonly TargetWalk[], topN: number): DiskUsageEntry[] {
  const byLabel = new Map<string, DiskUsageEntry>();
  const childrenByLabel = new Map<string, DiskUsageChild[]>();
  for (const walk of walks) {
    const totals = unitTotalsForReport(walk);
    const existing = byLabel.get(walk.label);
    if (existing) {
      existing.bytes += totals.bytes;
      existing.truncated = existing.truncated || totals.truncated;
      if (totals.unreadable) {
        existing.unreadable = true;
      }
    } else {
      byLabel.set(walk.label, {
        label: walk.label,
        path: walk.firstPath,
        bytes: totals.bytes,
        truncated: totals.truncated,
        ...(totals.unreadable ? { unreadable: true } : {}),
      });
    }
    if (walk.childName && (totals.bytes > 0 || totals.truncated)) {
      const list = childrenByLabel.get(walk.label) ?? [];
      list.push({ name: walk.childName, bytes: totals.bytes, truncated: totals.truncated });
      childrenByLabel.set(walk.label, list);
    }
  }
  const entries: DiskUsageEntry[] = [];
  for (const entry of byLabel.values()) {
    if (entry.bytes <= 0 && !entry.truncated) {
      continue;
    }
    const children = childrenByLabel.get(entry.label);
    if (children && children.length > 1) {
      children.sort((a, b) => b.bytes - a.bytes);
      entry.children = children.slice(0, ATTRIBUTION_CHILD_TOP_N);
    }
    entries.push(entry);
  }
  entries.sort((a, b) => b.bytes - a.bytes);
  return foldAttributionTail(entries, topN);
}

export interface MeasureDiskAttributionOptions {
  stateDir?: string;
  playerOneHome?: string | null;
  targets?: DiskAttributionTarget[];
  entryBudget?: number;
  timeBudgetMs?: number;
  maxPending?: number;
  topN?: number;
  nowMs?: number;
  racyWindowMs?: number;
  reverifyIntervalMs?: number;
  maxReverifyDirsPerPass?: number;
  maxCachedDirs?: number;
}

export interface DiskAttributionSampler {
  /** Run one bounded pass, resuming any unfinished walk and skipping unchanged dirs. */
  sample: (opts?: MeasureDiskAttributionOptions) => Promise<DiskUsageEntry[]>;
  /** True when at least one walk unit paused mid-cycle on a budget/deadline. */
  hasInProgressCycle: () => boolean;
  /** Drop all retained cursors and folder caches. */
  reset: () => void;
}

/**
 * Stateful, incremental disk-attribution sampler.
 *
 * Each call stays within the entry and time budgets, interleaving categories
 * round-robin. When a large tree (such as 337k workspace files) outruns one
 * pass, the remaining cursor stays alive so the next pass finishes the cycle
 * instead of restarting at zero and staying permanently truncated. Once a
 * cycle completes, unchanged directories reuse their cached direct byte totals
 * on future refreshes (validated by `(ino, mtimeMs, ctimeMs)` per directory),
 * with a small rolling reverify budget for in-place file growth.
 */
export function createDiskAttributionSampler(defaultOpts?: MeasureDiskAttributionOptions): DiskAttributionSampler {
  const unitsByKey = new Map<string, TargetWalk>();
  let cachedDirsCount = 0;

  const sample = async (callOpts?: MeasureDiskAttributionOptions): Promise<DiskUsageEntry[]> => {
    const opts = { ...defaultOpts, ...callOpts };
    const stateDir = opts.stateDir ?? resolveStateDir();
    const targets =
      opts.targets ??
      (await resolveDefaultAttributionTargets(
        stateDir,
        opts.playerOneHome === undefined ? defaultAttributionHome() : opts.playerOneHome,
      ));

    // Build per-label groups first, then interleave them so no category is starved.
    const groups: TargetWalk[][] = [];
    const liveKeys = new Set<string>();
    for (const target of targets) {
      const group: TargetWalk[] = [];
      for (const unit of await resolveWalkUnits(target)) {
        const unitKey = `${target.label}\0${unit.childName ?? ""}\0${unit.paths.join("\0")}`;
        liveKeys.add(unitKey);
        let walk = unitsByKey.get(unitKey);
        if (!walk) {
          walk = {
            unitKey,
            label: target.label,
            ...(unit.childName ? { childName: unit.childName } : {}),
            firstPath: unit.paths[0] ?? "",
            rootPaths: [...unit.paths],
            stack: [],
            pendingFiles: null,
            cycleBytes: 0,
            overflowed: false,
            unreadable: false,
            inCycle: false,
            visitedDirs: new Set(),
            dirs: new Map(),
            completedTotals: null,
          };
          unitsByKey.set(unitKey, walk);
        } else {
          walk.firstPath = unit.paths[0] ?? "";
          walk.rootPaths = [...unit.paths];
        }
        group.push(walk);
      }
      if (group.length > 0) {
        groups.push(group);
      }
    }

    // Prune units whose target disappeared so vanished directories drop immediately.
    for (const [key, walk] of unitsByKey) {
      if (!liveKeys.has(key)) {
        cachedDirsCount = Math.max(0, cachedDirsCount - walk.dirs.size);
        unitsByKey.delete(key);
      }
    }

    const walks: TargetWalk[] = [];
    for (let index = 0; groups.some((group) => index < group.length); index += 1) {
      for (const group of groups) {
        const walk = group[index];
        if (walk) {
          walks.push(walk);
        }
      }
    }

    const anyResuming = walks.some((walk) => walk.inCycle);
    for (const walk of walks) {
      if (!anyResuming || (!walk.inCycle && walk.completedTotals === null)) {
        startNewUnitCycle(walk);
      }
    }

    const nowMs = opts.nowMs ?? Date.now();
    const budget: WalkBudget = {
      entries: opts.entryBudget ?? DEFAULT_ATTRIBUTION_ENTRY_BUDGET,
      deadlineMs: Date.now() + (opts.timeBudgetMs ?? DEFAULT_ATTRIBUTION_TIME_BUDGET_MS),
      pending: walks.reduce((sum, walk) => sum + walkPendingCount(walk), 0),
      maxPending: opts.maxPending ?? ATTRIBUTION_MAX_PENDING,
      reverifyRemaining: opts.maxReverifyDirsPerPass ?? ATTRIBUTION_MAX_REVERIFY_PER_PASS,
      nowMs,
      racyWindowMs: opts.racyWindowMs ?? ATTRIBUTION_RACY_WINDOW_MS,
      reverifyIntervalMs: opts.reverifyIntervalMs ?? ATTRIBUTION_REVERIFY_INTERVAL_MS,
      cachedDirsCount,
      maxCachedDirs: opts.maxCachedDirs ?? ATTRIBUTION_MAX_CACHED_DIRS,
    };

    let active = walks.filter((walk) => walk.inCycle && unitHasWork(walk));
    while (active.length > 0 && budget.entries > 0 && Date.now() <= budget.deadlineMs) {
      for (const walk of active) {
        for (let step = 0; step < ATTRIBUTION_ROUND_CHUNK && unitHasWork(walk); step += 1) {
          if (budget.entries <= 0 || Date.now() > budget.deadlineMs) {
            break;
          }
          budget.entries -= 1;
          await stepWalk(walk, budget);
        }
        if (walk.inCycle && !unitHasWork(walk)) {
          finalizeUnitCycle(walk, budget);
        }
      }
      active = active.filter((walk) => walk.inCycle && unitHasWork(walk));
    }

    for (const walk of walks) {
      if (walk.inCycle && !unitHasWork(walk)) {
        finalizeUnitCycle(walk, budget);
      }
    }
    cachedDirsCount = budget.cachedDirsCount;
    return aggregateAttributionEntries(walks, opts.topN ?? ATTRIBUTION_TOP_N);
  };

  const hasInProgressCycle = (): boolean => {
    for (const walk of unitsByKey.values()) {
      if (walk.inCycle) {
        return true;
      }
    }
    return false;
  };

  const reset = (): void => {
    unitsByKey.clear();
    cachedDirsCount = 0;
  };

  return { sample, hasInProgressCycle, reset };
}

export async function measureDiskAttribution(opts?: MeasureDiskAttributionOptions): Promise<DiskUsageEntry[]> {
  const sampler = createDiskAttributionSampler(opts);
  try {
    return await sampler.sample(opts);
  } finally {
    // Drop queues/caches eagerly for one-shot callers.
    sampler.reset();
  }
}

/**
 * Keep the largest labels and sum the rest into `other` rather than dropping
 * them. Dropping is the tempting version and the wrong one: those bytes are
 * measured, and discarding them silently moves them into the unattributed
 * remainder the operator is trying to understand.
 */
function foldAttributionTail(entries: DiskUsageEntry[], topN: number): DiskUsageEntry[] {
  if (entries.length <= topN) {
    return entries;
  }
  const kept = entries.slice(0, topN);
  const tail = entries.slice(topN);
  const folded: DiskUsageEntry = {
    label: "other",
    path: "",
    bytes: tail.reduce((sum, entry) => sum + entry.bytes, 0),
    truncated: tail.some((entry) => entry.truncated),
  };
  // An `other` label may already exist (loose root files land there); merging
  // keeps one segment per label, which the UI keys on.
  const existing = kept.find((entry) => entry.label === "other");
  if (existing) {
    existing.bytes += folded.bytes;
    existing.truncated = existing.truncated || folded.truncated;
    kept.sort((a, b) => b.bytes - a.bytes);
    return kept;
  }
  kept.push(folded);
  kept.sort((a, b) => b.bytes - a.bytes);
  return kept;
}

// ── Attribution coverage: what the rows leave unmeasured ────────────────────

/**
 * One watched mount, the attribution rows that sit on it, and the used space
 * none of them accounts for. The walk is bounded on purpose (the entry and time
 * budgets above), so the rows measure PART of the disk. Every reader that
 * presents them has to present the remainder beside them, or a partial
 * measurement reads as the whole story: on tenant-1a2b3c4e (#918) the rows totalled
 * 13 GB of 21 GB used and nothing said so, and resource_status named a 1 MiB
 * row as the largest consumer of a disk at 88%.
 *
 * Mirrors `diskMountBreakdowns` in ui/src/monitors/system-resources.ts, which
 * draws the Resources page; resource-disk.ui-parity.test.ts pins the two.
 */
export interface DiskMountAttribution {
  mount: DiskMountSample;
  /** The rows on this mount, in attribution order (largest first). */
  entries: DiskUsageEntry[];
  usedBytes: number;
  /** Sum of the rows on this mount: a floor whenever `scanComplete` is false. */
  attributedBytes: number;
  /** Used bytes no row accounts for, `max(0, used - attributed)`. */
  unmeasuredBytes: number;
  /** False when a row on this mount hit a scan bound or could not be read,
   *  so part of `unmeasuredBytes` really belongs to that row. */
  scanComplete: boolean;
}

function attributionPathKey(p: string): string {
  return `${p.replace(/\\+/g, "/").replace(/\/+$/, "")}/`;
}

/**
 * Each row goes to the mount whose path is its longest prefix. A row that
 * matches no mount, including the folded `other` row (it has no path), goes to
 * the first mount, the state dir, rather than disappearing: dropping it would
 * move measured bytes into the remainder.
 */
export function diskMountAttribution(
  mounts: readonly DiskMountSample[],
  attribution: readonly DiskUsageEntry[] | undefined,
): DiskMountAttribution[] {
  const byMountPath = new Map<string, DiskUsageEntry[]>(mounts.map((mount) => [mount.path, []]));
  for (const entry of attribution ?? []) {
    const entryPath = entry.path ? attributionPathKey(entry.path) : "";
    let best: DiskMountSample | undefined;
    let bestLength = -1;
    for (const mount of mounts) {
      const mountPath = attributionPathKey(mount.path);
      if (entryPath.startsWith(mountPath) && mountPath.length > bestLength) {
        best = mount;
        bestLength = mountPath.length;
      }
    }
    const target = best ?? mounts[0];
    if (target) {
      byMountPath.get(target.path)?.push(entry);
    }
  }
  return mounts.map((mount) => {
    const entries = byMountPath.get(mount.path) ?? [];
    const usedBytes = Math.max(0, mount.totalBytes - mount.freeBytes);
    const attributedBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    return {
      mount,
      entries,
      usedBytes,
      attributedBytes,
      unmeasuredBytes: Math.max(0, usedBytes - attributedBytes),
      scanComplete: !entries.some((entry) => entry.truncated || entry.unreadable === true),
    };
  });
}

/** The whole-disk view every text surface (tool, notice, job alert) speaks from. */
export interface DiskAttributionCoverage {
  usedBytes: number;
  attributedBytes: number;
  unmeasuredBytes: number;
  /** False when any row hit a scan bound or could not be read. */
  scanComplete: boolean;
  /** The row with the most measured bytes. */
  largest: DiskUsageEntry;
  /**
   * True only when the rows may be presented as THE consumers: every row was
   * measured to the end, and the unmeasured remainder is no larger than the
   * largest row, so nothing outside the rows can outrank it. Otherwise a reader
   * says "largest measured", states the remainder, and asks for a targeted du.
   */
  conclusive: boolean;
}

/** Null when there are no rows yet: nothing was measured, so there is nothing to qualify. */
export function diskAttributionCoverage(
  mounts: readonly DiskMountSample[],
  attribution: readonly DiskUsageEntry[] | undefined,
): DiskAttributionCoverage | null {
  if (!attribution || attribution.length === 0) {
    return null;
  }
  const perMount = diskMountAttribution(mounts, attribution);
  const usedBytes = perMount.reduce((sum, mount) => sum + mount.usedBytes, 0);
  const attributedBytes = perMount.reduce((sum, mount) => sum + mount.attributedBytes, 0);
  const unmeasuredBytes = perMount.reduce((sum, mount) => sum + mount.unmeasuredBytes, 0);
  // Every row, not only those a mount claimed: with no mounts sampled the rows
  // still say whether the scan finished.
  const scanComplete = !attribution.some((entry) => entry.truncated || entry.unreadable === true);
  const largest = attribution.reduce((best, entry) => (entry.bytes > best.bytes ? entry : best));
  return {
    usedBytes,
    attributedBytes,
    unmeasuredBytes,
    scanComplete,
    largest,
    conclusive: scanComplete && unmeasuredBytes <= largest.bytes,
  };
}

/**
 * A row's size as text. A row the scan did not finish is a floor and is never
 * named without "at least"; a row it may not read has no size at all.
 */
export function diskRowSizeText(entry: DiskUsageEntry, format: (bytes: number) => string): string {
  if (entry.unreadable === true) {
    return "not measurable";
  }
  return entry.truncated ? `at least ${format(entry.bytes)}` : format(entry.bytes);
}

/** "8.5 GiB (40% of used) not measured", or "" when the rows cover the used space. */
export function diskUnmeasuredText(coverage: DiskAttributionCoverage, format: (bytes: number) => string): string {
  if (coverage.unmeasuredBytes <= 0) {
    return "";
  }
  const share =
    coverage.usedBytes > 0 ? ` (${Math.round((coverage.unmeasuredBytes / coverage.usedBytes) * 100)}% of used)` : "";
  return `${format(coverage.unmeasuredBytes)}${share} not measured`;
}

// ── npx install-tree pruning ────────────────────────────────────────────────

/**
 * `npx` keys its install trees on the exact invocation spec and never removes
 * one (#415). Every ACP coding harness we launch goes through `npx`, so each
 * adapter release mints a fresh ~500 MB tree and orphans the previous one: a
 * dev tenant reached 1.4 GB across three trees, one stale for seven weeks.
 *
 * The trees are pure cache — removing one costs a re-download the next time
 * that exact spec runs, and nothing else. So the policy is an age rule, and
 * every removal is logged with what it was and how long it sat unused, because
 * an unexplained re-download is the only thing a person would notice.
 *
 * "Unused" reads access time as well as write time. Re-running an existing
 * spec reuses the tree WITHOUT rewriting it, so mtime alone would condemn the
 * adapter we launch every day. On a `noatime` mount atime never moves and this
 * degrades to install age, which costs a periodic re-download rather than
 * breaking anything.
 */
export const DEFAULT_NPX_TREE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Entry cap for sizing one condemned tree. An install tree is inherently
 * bounded, so this only reaps a pathological one; the size is for the log, and
 * a truncated figure never blocks the removal.
 */
const NPX_TREE_SIZE_ENTRY_BUDGET = 200_000;

/**
 * Files stat'd to date a tree, and the reason it is these and not the tree
 * itself.
 *
 * Reading a DIRECTORY updates its atime, so any walk of the state dir — our
 * own attribution pass every half hour, a backup, someone's `du` — refreshes
 * the tree root and makes every tree look freshly used forever. The manifests
 * are files: a directory walk stats them without reading them and leaves their
 * atime alone, while an npx run that reuses the tree reads them and moves it.
 * Measured both ways on 2026-08-17; the first live run pruned nothing because
 * this code trusted the root's atime.
 *
 * Stat itself never updates atime, so dating a tree does not disturb the
 * evidence — only the sizing walk that follows a decision to delete reads
 * directories.
 */
const NPX_TREE_USE_MARKERS = ["package.json", path.join("node_modules", ".package-lock.json")];

export interface PrunedNpxTree {
  dir: string;
  /** `name@range` entries from the tree's own package.json, when readable. */
  spec: string | null;
  bytes: number;
  /** The size walk hit its entry cap; the tree was still removed. */
  truncated: boolean;
  lastUsedAtMs: number;
  unusedDays: number;
}

export interface NpxPruneResult {
  /** Null when no npx cache directory exists on this host. */
  npxDir: string | null;
  scanned: number;
  removed: PrunedNpxTree[];
  bytesReclaimed: number;
  errors: string[];
}

/**
 * Resolve the npx install-tree directory the way the container actually sets
 * it: `NPM_CONFIG_CACHE` is the contract (Dockerfile ENV, the bare-metal
 * systemd drop-in, and the principal env allowlist all carry it), and the
 * state dir is the documented fallback layout. Never guesses a home directory.
 * Returns null when the directory does not exist, which is the normal case on
 * a host that has never run npx.
 */
export function resolveNpxInstallTreeDir(): string | null {
  const configured = process.env.NPM_CONFIG_CACHE?.trim();
  let cacheDir: string;
  if (configured) {
    cacheDir = configured;
  } else {
    try {
      cacheDir = path.join(resolveStateDir(), "tools", "npm-cache");
    } catch {
      return null;
    }
  }
  // Build the one path we are allowed to touch; never search for `_npx`
  // anywhere. A directory merely CONTAINING that segment is not this
  // directory, and a relative cache setting is not a location we trust.
  if (!path.isAbsolute(cacheDir)) {
    return null;
  }
  const npxDir = path.join(path.resolve(cacheDir), "_npx");
  try {
    // lstat, not stat: if `_npx` is a symlink, following it would put every
    // delete below in whatever it points at. A link here is not the known
    // location, so there is nothing to prune.
    const stat = fs.lstatSync(npxDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return null;
    }
  } catch {
    return null;
  }
  // Belt and braces after resolution: the directory we return must genuinely
  // be the npm cache's own `_npx`, not something a symlinked ancestor moved us
  // to. `realpath` collapses the lot, and the last segment has to be exact.
  try {
    const real = fs.realpathSync(npxDir);
    return path.basename(real) === "_npx" ? real : null;
  } catch {
    return null;
  }
}

/**
 * When the tree was last read or written: newest atime/mtime across its
 * manifests, plus the root's mtime as a floor.
 *
 * The root contributes its mtime and NOT its atime — writes into a directory
 * are real use, reads of it are usually somebody else's walk. A tree with no
 * readable manifest therefore dates from its install, which keeps a malformed
 * tree alive to its full age rather than deleting something we cannot date.
 */
function npxTreeLastUsedAtMs(dir: string): number | null {
  let newest: number | null = null;
  const consider = (value: number): void => {
    if (newest === null || value > newest) {
      newest = value;
    }
  };
  try {
    consider(fs.statSync(dir).mtimeMs);
  } catch {
    // Unreadable root: the caller sees the null and records it.
    return null;
  }
  for (const marker of NPX_TREE_USE_MARKERS) {
    try {
      const stat = fs.statSync(path.join(dir, marker));
      consider(Math.max(stat.atimeMs, stat.mtimeMs));
    } catch {
      // A missing manifest is normal; the root's mtime still dates the tree.
    }
  }
  return newest;
}

/** `name@range` pairs from the tree's manifest, for a log line a person can read. */
function npxTreeSpec(dir: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as {
      dependencies?: Record<string, unknown>;
    };
    const deps = parsed.dependencies;
    if (!deps || typeof deps !== "object") {
      return null;
    }
    const specs = Object.entries(deps)
      .filter(([, range]) => typeof range === "string")
      .map(([name, range]) => `${name}@${String(range)}`);
    return specs.length > 0 ? specs.join(", ") : null;
  } catch {
    return null;
  }
}

/** Bounded recursive size of one tree; stops counting at the entry budget. */
function measureTreeBytes(dir: string): { bytes: number; truncated: boolean } {
  let bytes = 0;
  let entries = 0;
  let truncated = false;
  const pending: string[] = [dir];
  while (pending.length > 0) {
    const current = pending.pop() as string;
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (entries >= NPX_TREE_SIZE_ENTRY_BUDGET) {
        truncated = true;
        return { bytes, truncated };
      }
      entries += 1;
      const childPath = path.join(current, child.name);
      if (child.isDirectory()) {
        pending.push(childPath);
        continue;
      }
      if (!child.isFile()) {
        continue;
      }
      try {
        bytes += fs.statSync(childPath).size;
      } catch {
        // Raced with something else removing it; it is not our space either way.
      }
    }
  }
  return { bytes, truncated };
}

/**
 * Remove npx install trees unused for longer than `maxAgeMs`.
 *
 * Never throws: a tree another principal owns and we cannot delete is an
 * error line, not a failed pass, and the next tree is still considered. The
 * callers guard it too, so nothing here can take the runtime down.
 *
 * EVERY comparison fails CLOSED. A missing or nonsense number keeps the tree,
 * because the failure modes are not symmetric: keeping a stale tree costs disk
 * we can reclaim tomorrow, and deleting a live one costs a re-download now.
 * Note that `NaN <= maxAgeMs` is false, so an unchecked NaN would fall through
 * to the delete — which is why the numbers are checked rather than trusted.
 */
export async function pruneNpxInstallTrees(opts: {
  nowMs: number;
  maxAgeMs?: number;
  /** Test seam; production resolves the directory itself. */
  npxDir?: string | null;
}): Promise<NpxPruneResult> {
  // A zero, negative or nonsense age limit would condemn the whole cache, so it
  // is not honoured: fall back to the default rather than to "delete everything".
  const requestedMaxAgeMs = opts.maxAgeMs ?? DEFAULT_NPX_TREE_MAX_AGE_MS;
  const maxAgeMs =
    Number.isFinite(requestedMaxAgeMs) && requestedMaxAgeMs > 0 ? requestedMaxAgeMs : DEFAULT_NPX_TREE_MAX_AGE_MS;
  const npxDir = opts.npxDir === undefined ? resolveNpxInstallTreeDir() : opts.npxDir;
  const result: NpxPruneResult = {
    npxDir,
    scanned: 0,
    removed: [],
    bytesReclaimed: 0,
    errors: [],
  };
  if (!npxDir) {
    return result;
  }
  // An unusable clock dates nothing, so there is no safe removal to make.
  if (!Number.isFinite(opts.nowMs)) {
    result.errors.push(`refusing to prune: nowMs is ${String(opts.nowMs)}`);
    return result;
  }
  // The seam accepts a directory directly; hold it to the same rule as the
  // resolved one, so a relative or empty path can never make `rm` act on the
  // working directory.
  if (!path.isAbsolute(npxDir)) {
    result.errors.push(`refusing to prune a non-absolute path: ${npxDir}`);
    return result;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(npxDir, { withFileTypes: true });
  } catch (err) {
    result.errors.push(`read ${npxDir}: ${String(err)}`);
    return result;
  }
  for (const entry of entries) {
    // isDirectory() is false for a symlink, so a linked entry is skipped here
    // and never recursed into. That matters: this function deletes recursively,
    // and a link is the only way something inside `_npx` could point out of it.
    if (!entry.isDirectory()) {
      continue;
    }
    result.scanned += 1;
    const dir = path.join(npxDir, entry.name);
    const lastUsedAtMs = npxTreeLastUsedAtMs(dir);
    if (lastUsedAtMs === null || !Number.isFinite(lastUsedAtMs)) {
      result.errors.push(`stat ${dir}: no usable timestamp`);
      continue;
    }
    const ageMs = opts.nowMs - lastUsedAtMs;
    // Positive test, not a negated one: only an age we can compute AND that
    // exceeds the limit removes anything.
    if (!(Number.isFinite(ageMs) && ageMs > maxAgeMs)) {
      continue;
    }
    const spec = npxTreeSpec(dir);
    const { bytes, truncated } = measureTreeBytes(dir);
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
    } catch (err) {
      result.errors.push(`remove ${dir}: ${String(err)}`);
      continue;
    }
    result.removed.push({
      dir,
      spec,
      bytes,
      truncated,
      lastUsedAtMs,
      unusedDays: Math.floor(ageMs / (24 * 60 * 60 * 1000)),
    });
    result.bytesReclaimed += bytes;
  }
  for (const tree of result.removed) {
    log.info(
      `pruned npx install tree ${tree.spec ?? path.basename(tree.dir)}: ` +
        `${Math.round(tree.bytes / (1024 * 1024))} MB${tree.truncated ? "+" : ""}, ` +
        `unused ${tree.unusedDays} days`,
    );
  }
  if (result.errors.length > 0) {
    log.warn(`npx install-tree prune had failures: ${result.errors.join("; ")}`);
  }
  return result;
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
  /** npx install trees removed by the age rule. */
  npxTreesPruned: number;
  /** Bytes those trees held. */
  npxBytesReclaimed: number;
  errors: string[];
}

/**
 * Reclaim space with machinery that already exists BEFORE anyone is alerted:
 * history rollup/retention (incl. its WAL truncate), a cron run-log sweep,
 * a sessions.db WAL checkpoint, and the npx install-tree age rule. All levers
 * are bounded and delete nothing a retention policy has not already condemned
 * — anything more aggressive is the resource-guard agent's cooperative job,
 * not the monitor's.
 *
 * Never throws; every lever is individually guarded.
 */
export async function runDiskSelfHelp(opts: {
  nowMs: number;
  retention?: Partial<ResourceRetention>;
  /** Test seam; the default store path is skipped under vitest (hermeticity). */
  cronStorePath?: string;
  /** Test seam; production resolves the npx cache directory itself. */
  npxDir?: string | null;
}): Promise<DiskSelfHelpResult> {
  const errors: string[] = [];
  let historyPruned = 0;
  let cronLogsPruned = 0;
  let sessionsWalCheckpointed = false;
  let npxTreesPruned = 0;
  let npxBytesReclaimed = 0;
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
      cronLogsPruned = await pruneAllCronRunLogs(opts.cronStorePath ? { storePath: opts.cronStorePath } : undefined);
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
  try {
    // Same hermeticity contract as the cron sweep: an explicit directory is
    // the deliberate test seam, the implicit real one is skipped under vitest.
    if (opts.npxDir !== undefined || !process.env.VITEST) {
      const pruned = await pruneNpxInstallTrees({
        nowMs: opts.nowMs,
        ...(opts.npxDir !== undefined ? { npxDir: opts.npxDir } : {}),
      });
      npxTreesPruned = pruned.removed.length;
      npxBytesReclaimed = pruned.bytesReclaimed;
      errors.push(...pruned.errors.map((error) => `npx: ${error}`));
    }
  } catch (err) {
    errors.push(`npx: ${String(err)}`);
  }
  if (errors.length > 0) {
    log.warn(`disk self-help pass had failures: ${errors.join("; ")}`);
  }
  return {
    ranAtMs: opts.nowMs,
    historyPruned,
    cronLogsPruned,
    sessionsWalCheckpointed,
    npxTreesPruned,
    npxBytesReclaimed,
    errors,
  };
}
