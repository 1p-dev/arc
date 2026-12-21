import * as fs from "node:fs";
import * as nodePath from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import {
  createContainingPathIndex,
  isWithin,
  relativeWithin,
  resolveCanonicalPathSync,
  resolvePlayerOneStateDir,
  type ContainingPathIndex,
} from "../canon/paths.js";
import { bootOpenLateStep } from "../infra/boot-profiler.js";
import type { BootWindowWait } from "../infra/boot-window.js";
import { subscribeDomainEvents } from "../infra/domain-events/bus.js";
import { emitWorkspaceFilesUpdated } from "../infra/domain-events/publishers.js";
import { updatePlanTimestampForWorkspace } from "../jobs/store/jobs.js";
import type { PluginLogger } from "../plugins/types.js";
import { resolveWorkspaceBase } from "../workspaces/files.js";
import { workspaceGet, workspaceList } from "../workspaces/manager.js";
import {
  buildParcelWatcherIgnorePatterns,
  compileCustomWatchIgnore,
  isWorkspaceIgnoredRelativePath,
  type CustomWatchIgnoreMatcher,
} from "../workspaces/watch-ignore.js";
import {
  createFoldChangeNotifier,
  type FoldChangeNotifier,
  type FoldChangeNotifierStats,
} from "./fold-change-notifier.js";
import {
  watchDirectory,
  type DirWatchEvent,
  type DirWatcherBackend,
  type DirWatcherBackendPreference,
  type DirWatcherCatchupInfo,
  type DirWatcherHandle,
  type ParcelWatcherModule,
} from "./native-dir-watcher.js";

const DEBOUNCE_MS = 3000;
const DEBOUNCE_MAX_WAIT_MS = 30_000;
const READMIT_DEBOUNCE_MS = 250;
const READMIT_SLICE_SIZE = 250;
const EXHAUSTED_WARN_COOLDOWN_MS = 60_000;
const SKIP_PREFIXES = ["/tmp", "/var/tmp"];

/** Linux sysctl controlling the kernel inotify per-instance event queue depth. */
export const INOTIFY_MAX_QUEUED_EVENTS_PATH = "/proc/sys/fs/inotify/max_queued_events";
/** Recommended minimum `fs.inotify.max_queued_events` to avoid silent `IN_Q_OVERFLOW` drops. */
export const RECOMMENDED_INOTIFY_MAX_QUEUED_EVENTS = 262_144;

export type WatcherInotifyQueueLimitWarning = {
  /** Current kernel limit read from `/proc/sys/fs/inotify/max_queued_events`. */
  current: number;
  /** Recommended minimum (`262144`) to avoid silent inotify queue overflows. */
  recommended: number;
  /** Plain-English explanation of the risk. */
  reason: string;
};

/**
 * Read Linux's `/proc/sys/fs/inotify/max_queued_events` once at watcher start.
 * Returns `null` on non-Linux hosts or whenever the procfs file is unreadable
 * or unparseable (sandboxed containers, etc.) so callers stay quiet.
 */
export function readLinuxInotifyQueueLimit(options?: { platform?: NodeJS.Platform; filePath?: string }): number | null {
  if ((options?.platform ?? process.platform) !== "linux") {
    return null;
  }
  try {
    const raw = fs.readFileSync(options?.filePath ?? INOTIFY_MAX_QUEUED_EVENTS_PATH, "utf8").trim();
    if (!/^\d+$/.test(raw)) {
      return null;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Build the low inotify queue warning object when `limit` is below 262,144. */
export function checkInotifyQueueLimitWarning(limit: number | null): WatcherInotifyQueueLimitWarning | undefined {
  if (limit === null || limit >= RECOMMENDED_INOTIFY_MAX_QUEUED_EVENTS) {
    return undefined;
  }
  return {
    current: limit,
    recommended: RECOMMENDED_INOTIFY_MAX_QUEUED_EVENTS,
    reason:
      `fs.inotify.max_queued_events is ${limit} (recommended >= ${RECOMMENDED_INOTIFY_MAX_QUEUED_EVENTS}); ` +
      `file changes during large bursts can be missed until a restart.`,
  };
}

// Recursive watching with the kernel inotify API consumes one watch per
// subdirectory. Every tenant pod's workspaces include full git checkouts of
// the player-one / player-one-admin repos (~5K dirs each), and the host's
// `fs.inotify.max_user_watches` is shared across all containers running as the
// same uid. Without filtering, a handful of tenants on one node exhaust the
// quota and the workspace-watcher emits ENOSPC. Bulk scratch and dependency
// dirs (`.git/`, `.cache/`, `node_modules/`, `__pycache__/`, `venv/`, `tmp/`)
// are skipped via `isWorkspaceIgnoredRelativePath` in `workspaces/watch-ignore.ts`.
//
// The exclusion MUST be evaluated against the path RELATIVE to the watch
// root, never the absolute path: the standard workspace base lives inside a
// dot directory (`~/.1p/workspaces`), and tests root workspaces under `/tmp`,
// so an absolute-path test would ignore THE ROOT ITSELF — zero dirs watched,
// zero events, silently. That was live from the chokidar switch (9431326)
// until 2026-07-04 on every standard install; only custom-path workspaces
// outside dot dirs ever produced events.

// A watch costs the main thread work and memory for every file and folder
// under its root: chokidar reads each directory, lstats each entry and keeps an
// fs.watch handle and its bookkeeping per entry, files included. Nothing about
// a workspace bounds that. On 2026-10-14 a job on a customer tenant left about
// 146,000 entries of hostile-input test fixtures in its workspace: directory
// chains 1,500 levels deep and symlinks into /usr/lib/python3.11. Every boot
// walked all of it after readiness, starved /healthz until the liveness probe
// killed the gateway, and finally ran the heap out of memory, so the tenant
// restarted every few minutes for two days. These three limits bound the walk
// whatever a workspace holds. Measured the same day, the largest watched trees
// were about 40,000 entries (a large production workspace) and 14 levels deep.

/** Directory levels below a watch root that are walked and watched. */
export const WATCH_MAX_DEPTH = 24;

/** Files and folders one watch root holds. Past it, new paths are not
 *  watched (one warning names the largest areas) until deletions free room. */
export const WATCH_MAX_ENTRIES = 50_000;

/** Maximum distinct refused paths remembered per watch root for bounded
 *  re-admission once deletions free budget slots (no full rescan). */
export const WATCH_MAX_REFUSED_QUEUE = 2_000;

/**
 * The late boot step a watch root's first walk runs under, from
 * `chokidar.watch` to its `ready` event. The bounds above cap the walk; this
 * names it while it runs, so a block it causes after readiness is attributed
 * on the lag monitor's lines and in the clean-shutdown sentinel rather than
 * inferred from a restart cadence, as the 2026-10-14 loop was (#64).
 */
export const WORKSPACE_WATCH_SCAN_STEP = "workspace-watch:initial-scan";

/** Where the budget ran out: the first refused path and the largest areas
 *  (the first two path segments below the root, e.g. `projects/<id>`). */
export type WatchBudgetExhausted = {
  maxEntries: number;
  firstRefused: string;
  largest: Array<{ area: string; entries: number }>;
};

export type WatchReadmitOverflow = {
  maxRefusedQueue: number;
  firstDropped: string;
};

/** The entry budget of one watch root. `size` is what the watch holds now,
 *  `refused` how many lookups of new paths it turned away, `pendingReadmit`
 *  how many distinct refused paths are queued for bounded re-admission once
 *  deletions free space, and `readmitOverflow` how many refusals could not be
 *  queued once the re-admission queue filled (cleared only on restart). */
export type WatchBudget = {
  readonly size: number;
  readonly maxEntries: number;
  readonly refused: number;
  readonly pendingReadmit: number;
  readonly readmitOverflow: number;
  readonly exhausted: boolean;
  /** A path chokidar reported gone frees its place. */
  release(p: string): void;
  /** Pop up to `limit` queued refused paths (as absolute paths) while room exists. */
  drainRefused(limit: number): string[];
};

/** Chokidar `ignored` filter scoped below `root` (see comment above). The
 *  root itself and anything outside it are never ignored here. With a budget,
 *  a path the patterns let through must also find room in it. Exported for
 *  tests. */
export function makeWatchIgnoreFilter(
  root: string,
  budgetOptions?: {
    maxEntries?: number;
    maxRefusedQueue?: number;
    /** Minimum interval between repeated budget-exhausted warnings (ms). Default: 60s. */
    warnCooldownMs?: number;
    /** Clock source for warning cooldown (tests). */
    now?: () => number;
    onExhausted?: (info: WatchBudgetExhausted) => void;
    onReadmitOverflow?: (info: WatchReadmitOverflow) => void;
    onRoomAvailable?: () => void;
    extraIgnore?: readonly string[] | CustomWatchIgnoreMatcher;
  },
): ((p: string) => boolean) & { budget?: WatchBudget } {
  const resolvedRoot = nodePath.resolve(root);
  const relativeOf = (p: string): string => nodePath.relative(resolvedRoot, nodePath.resolve(p));
  const extraIgnore = budgetOptions?.extraIgnore;
  const customIgnore = !extraIgnore
    ? undefined
    : "matchesSegments" in extraIgnore
      ? extraIgnore
      : extraIgnore.length > 0
        ? compileCustomWatchIgnore(extraIgnore)
        : undefined;
  const maxEntries = budgetOptions?.maxEntries;

  // Keyed by the path below the root, which every call computes anyway.
  const admitted = new Set<string>();
  const areaEntries = new Map<string, number>();
  const refusedQueue = new Set<string>();
  const maxRefusedQueue = Math.max(1, budgetOptions?.maxRefusedQueue ?? WATCH_MAX_REFUSED_QUEUE);
  const warnCooldownMs = Math.max(0, budgetOptions?.warnCooldownMs ?? EXHAUSTED_WARN_COOLDOWN_MS);
  const nowFn = budgetOptions?.now ?? Date.now;
  let refused = 0;
  let readmitOverflow = 0;
  let reported = false;
  let lastExhaustedWarnAt = -Infinity;
  let overflowReported = false;
  // The folder an entry sits in, cut to its first two segments; a top-level
  // folder is its own area.
  const areaOf = (rel: string): string => {
    const parts = rel.split(/[/\\]/);
    return parts.slice(0, Math.max(1, Math.min(2, parts.length - 1))).join("/");
  };

  const filter = (p: string): boolean => {
    const rel = relativeOf(p);
    if (!rel) {
      return false;
    }
    // path-comparison-allow: the chokidar root against its own event path -- one
    // watcher, one spelling; the remainder is matched against the shared ignore rules.
    if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) {
      return false;
    } // outside the root — chokidar won't emit these anyway
    if (isWorkspaceIgnoredRelativePath(rel, customIgnore)) {
      return true;
    }
    if (maxEntries === undefined || admitted.has(rel)) {
      return false;
    }
    if (admitted.size < maxEntries) {
      refusedQueue.delete(rel);
      admitted.add(rel);
      const area = areaOf(rel);
      areaEntries.set(area, (areaEntries.get(area) ?? 0) + 1);
      return false;
    }
    refused++;
    if (!refusedQueue.has(rel)) {
      if (refusedQueue.size < maxRefusedQueue) {
        refusedQueue.add(rel);
      } else {
        readmitOverflow++;
        if (!overflowReported) {
          overflowReported = true;
          budgetOptions?.onReadmitOverflow?.({ maxRefusedQueue, firstDropped: rel });
        }
      }
    }
    if (!reported) {
      reported = true;
      const now = nowFn();
      if (now - lastExhaustedWarnAt >= warnCooldownMs) {
        lastExhaustedWarnAt = now;
        const largest = [...areaEntries.entries()]
          .toSorted((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([area, entries]) => ({ area, entries }));
        budgetOptions?.onExhausted?.({ maxEntries, firstRefused: rel, largest });
      }
    }
    return true;
  };

  if (maxEntries === undefined) {
    return filter;
  }
  const budget: WatchBudget = {
    get size() {
      return admitted.size;
    },
    get maxEntries() {
      return maxEntries;
    },
    get refused() {
      return refused;
    },
    get pendingReadmit() {
      return refusedQueue.size;
    },
    get readmitOverflow() {
      return readmitOverflow;
    },
    get exhausted() {
      return admitted.size >= maxEntries || refusedQueue.size > 0 || readmitOverflow > 0;
    },
    release(p: string) {
      const rel = relativeOf(p);
      refusedQueue.delete(rel);
      if (!admitted.delete(rel)) {
        return;
      }
      const area = areaOf(rel);
      const left = (areaEntries.get(area) ?? 1) - 1;
      if (left > 0) {
        areaEntries.set(area, left);
      } else {
        areaEntries.delete(area);
      }
      if (admitted.size < maxEntries) {
        if (refusedQueue.size > 0) {
          budgetOptions?.onRoomAvailable?.();
        } else {
          reported = false;
        }
      }
    },
    drainRefused(limit: number): string[] {
      const available = Math.max(0, maxEntries - admitted.size);
      const take = Math.min(Math.max(0, limit), available, refusedQueue.size);
      if (take === 0) {
        return [];
      }
      const out: string[] = [];
      for (const rel of refusedQueue) {
        if (out.length >= take) {
          break;
        }
        refusedQueue.delete(rel);
        out.push(nodePath.join(resolvedRoot, rel));
      }
      if (refusedQueue.size === 0 && admitted.size < maxEntries) {
        reported = false;
      }
      return out;
    },
  };
  return Object.assign(filter, { budget });
}

/** The chokidar options of a workspace watch. Symlinks are reported but never
 *  followed: a link may lead anywhere (`/usr/lib`, `/`, back into its own
 *  tree), and what it leads to is not this workspace's to watch. Exported for
 *  tests. */
export function workspaceWatchOptions(ignored: (p: string) => boolean) {
  return {
    ignored,
    ignoreInitial: true,
    persistent: true,
    awaitWriteFinish: false,
    followSymlinks: false,
    depth: WATCH_MAX_DEPTH,
  } as const;
}

type WorkspaceEntry = { id: string; localPath: string; foldProjectId?: string; foldSubdir?: string };

/** Cached view of the memory_systems registry, refreshed on
 *  `memory_systems.updated` events + a TTL. `indexedRoot` is the system's
 *  Fold project root (`<system_root>/memory/`); changes under it notify the
 *  system's own fold project — the binding lives on the `memory_systems` row,
 *  NOT `workspaces.foldProjectId`, so the workspace path above never covers
 *  these (RC-D: memory systems never index on installs where fold's own
 *  watcher is off). */
type MemorySystemEntry = { slug: string; indexedRoot: string; foldProjectId: string | null };
const MS_CACHE_TTL_MS = 60_000;
const MAX_EVENT_PATHS = 128;

function isSkipped(resolved: string): boolean {
  // path-comparison-allow: SKIP_PREFIXES are literal system roots (/tmp and
  // friends), never the config home, so they have one spelling.
  return SKIP_PREFIXES.some((p) => resolved === p || resolved.startsWith(p + nodePath.sep));
}

/**
 * Canonicalise a path emitted by a `followSymlinks: false` chokidar watch root.
 *
 * Because chokidar never descends through symlinks below `watchRoot`, every
 * ancestor directory between `watchRoot` and `path.dirname(changed)` is a real
 * directory. For unlinks the leaf itself is already gone, so its canonical path
 * is `canonicalWatchRoot + relFromRoot` with zero syscalls. For live add/change
 * events only the leaf can be a symlink, checked by one `lstatSync` instead of
 * an O(N) `realpathSync` loop per registered workspace and memory system.
 */
function resolveWatcherCandidateInfo(
  watchRoot: string,
  canonicalWatchRoot: string,
  changed: string,
  event: DirWatchEvent,
): { canonical: string; isDirectory: boolean } {
  const relFromRoot = relativeWithin(watchRoot, changed, { realpath: false });
  if (relFromRoot === null) {
    return {
      canonical: resolveCanonicalPathSync(changed),
      isDirectory: event.isDirectory === true,
    };
  }
  const projected = relFromRoot === "" ? canonicalWatchRoot : nodePath.join(canonicalWatchRoot, relFromRoot);
  if (event.type === "delete") {
    return { canonical: projected, isDirectory: event.isDirectory === true };
  }
  try {
    const stat = fs.lstatSync(changed);
    if (stat.isSymbolicLink()) {
      return { canonical: resolveCanonicalPathSync(changed), isDirectory: false };
    }
    return { canonical: projected, isDirectory: event.isDirectory ?? stat.isDirectory() };
  } catch {
    // Path vanished between the watcher event and lstat (raced delete).
    return { canonical: projected, isDirectory: event.isDirectory === true };
  }
}

export type WatchIgnoreOverlap = {
  rule: string;
  kind: "workspace" | "fold-workspace" | "memory-system";
  label: string;
  path: string;
};

export type WorkspaceWatcherStats = {
  watcherCount: number;
  workspaceCount: number;
  /** Active watcher backend across roots (`"parcel-watcher"` by default, `"chokidar-fallback"` on fallback). */
  backend?: DirWatcherBackend | "mixed";
  /** True if any root fell back from native watching, hit `ENOSPC`, or exhausted its fallback entry budget. */
  degraded?: boolean;
  /**
   * Count of overflow errors reported by the backend callback. Note: on Linux,
   * `@parcel/watcher` 2.6.0 silently drops `IN_Q_OVERFLOW` inside C++ so this
   * stays 0 on inotify queue overflow; hosts should set
   * `fs.inotify.max_queued_events >= 262144`.
   */
  overflowCount?: number;
  /** Non-empty when one or more roots fell back from `@parcel/watcher`. */
  fallbackReasons?: string[];
  /** Startup snapshot catch-up outcomes per root (present when any root queued or failed an incremental Fold reindex, or replayed offline changes). */
  catchup?: Array<{ root: string } & DirWatcherCatchupInfo>;
  /** True when any chokidar fallback watch root is at its entry budget or still has refused paths waiting for re-admission. */
  budgetExhausted?: boolean;
  /** Total entries held across chokidar fallback watch roots. */
  entries?: number;
  /** Total entry capacity across chokidar fallback watch roots. */
  maxEntries?: number;
  /** Total lookups turned away while a watch root's fallback budget was full. */
  refused?: number;
  /** Distinct refused paths currently queued for bounded re-admission once room frees. */
  pendingReadmit?: number;
  /** Refusals dropped once the bounded re-admission queue filled (restart required). */
  readmitOverflow?: number;
  /** Present on Linux when `/proc/sys/fs/inotify/max_queued_events` was below 262,144 at watcher start. */
  inotifyQueueLimitLow?: WatcherInotifyQueueLimitWarning;
  /** `entries` is what the watch holds (0 on directory-only native watch);
   *  `refused` counts lookups of new paths turned away by the fallback budget. */
  roots: Array<{ root: string; workspaces: number; entries?: number; refused?: number }>;
  /** Active customer `workspaces.watchIgnore` rules and any workspace/Fold/Memory Space roots they cover. */
  watchIgnore?: {
    patterns: string[];
    overlaps: WatchIgnoreOverlap[];
  };
  foldNotifier?: FoldChangeNotifierStats;
};

export type WorkspaceWatcherDeps = {
  waitForBootWindow?: () => Promise<BootWindowWait>;
  /** Override watcher backend (`"auto"` defaults to `@parcel/watcher` with bounded `chokidar` fallback). */
  backend?: DirWatcherBackendPreference;
  /** Override restart snapshot directory (`null` disables snapshots, e.g. in isolated unit tests). */
  snapshotDir?: string | null;
  /** Injectable `@parcel/watcher` loader (tests). */
  parcelLoader?: () => Promise<ParcelWatcherModule>;
  /** Injectable incremental Fold reindex trigger when startup catch-up exceeds the 10k replay cap (tests). */
  queueIncrementalFoldReindex?: (root: string, projectIds: readonly string[]) => Promise<boolean>;
  /** Override per-root chokidar fallback entry budget (tests). */
  maxEntries?: number;
  /** Override bounded refused-path queue capacity per root (tests). */
  maxRefusedQueue?: number;
  /** Override debounce idle window in ms (tests). */
  debounceMs?: number;
  /** Override debounce max-wait ceiling in ms (tests). */
  debounceMaxWaitMs?: number;
  /** Override re-admission debounce in ms (tests). */
  readmitDebounceMs?: number;
  /** Injectable reader for `/proc/sys/fs/inotify/max_queued_events` (tests). */
  readInotifyMaxQueuedEvents?: () => number | null;
  /** Additional relative folder/path patterns skipped by the watcher (`workspaces.watchIgnore`). */
  watchIgnore?: readonly string[];
};

/**
 * Start watching the workspaces. At the gateway's boot the first watch waits
 * for the boot to be over (`deps.waitForBootWindow`, which `events/init.ts`
 * sets to `waitForPublishedBootWindowToClear`: readiness published, then a
 * quiet loop, each capped). Without it the watch starts at once.
 *
 * A chokidar watch walks its whole tree before it watches anything: a readdir
 * of every directory, an lstat of every entry and an inotify watch per
 * directory, all of it on the main thread. Over the workspace base that is
 * every file of every workspace, so it grows with the volume. It started at
 * the plugin load and ran through the whole boot: on tenant-1a2b3c4e the boot CPU
 * profiler's whole-window line named chokidar and readdirp as the heaviest
 * frames of our dependencies in every boot from 0.3.258 to 0.3.266
 * (`_addToNodeFs` with `setFsWatchListener` or `readdirp _formatEntry`: 3.5 to
 * 6.0 s in those two frames alone), competing with the boot steps the
 * readiness marker waits for (#878). Nothing
 * the boot serves needs the watch in its first minute: a change made meanwhile
 * is like one made while the runtime was down, which the watch never saw
 * either (`ignoreInitial`).
 */
export function startWorkspaceWatcher(
  logger?: PluginLogger,
  deps: WorkspaceWatcherDeps = {},
): { stop: () => void; stats: () => WorkspaceWatcherStats } {
  // No wait unless the caller asks for one: the gateway's boot does
  // (`events/init.ts`), and a caller that is not a boot (a test, a CLI, a host
  // that never publishes readiness) watches at once, as it always did.
  const waitForBootWindow = deps.waitForBootWindow;
  const maxEntriesPerRoot = deps.maxEntries ?? WATCH_MAX_ENTRIES;
  const maxRefusedQueuePerRoot = deps.maxRefusedQueue ?? WATCH_MAX_REFUSED_QUEUE;
  const debounceMs = deps.debounceMs ?? DEBOUNCE_MS;
  const debounceMaxWaitMs = deps.debounceMaxWaitMs ?? DEBOUNCE_MAX_WAIT_MS;
  const readmitDebounceMs = deps.readmitDebounceMs ?? READMIT_DEBOUNCE_MS;
  const inotifyQueueLimitLow = checkInotifyQueueLimitWarning(
    deps.readInotifyMaxQueuedEvents ? deps.readInotifyMaxQueuedEvents() : readLinuxInotifyQueueLimit(),
  );
  if (inotifyQueueLimitLow) {
    logger?.warn?.(
      `[workspace-watcher] ${inotifyQueueLimitLow.reason} ` +
        `Raise it with: sysctl -w fs.inotify.max_queued_events=${inotifyQueueLimitLow.recommended}`,
    );
  }
  const customWatchIgnore = deps.watchIgnore?.length ? compileCustomWatchIgnore(deps.watchIgnore) : null;
  if (customWatchIgnore) {
    for (const { pattern, reason } of customWatchIgnore.rejected) {
      logger?.warn?.(
        `[workspace-watcher] ignoring invalid workspaces.watchIgnore entry ${JSON.stringify(pattern)}: ${reason}`,
      );
    }
  }
  let stopped = false;
  // Until the deferred first watch starts, an update for a workspace that
  // existed at boot starts nothing: the list read after the wait covers it,
  // and a watcher started meanwhile would walk its tree inside the boot and
  // then again under the base watcher. A workspace created after the boot
  // began is not in that boot list and is watched straight away.
  let firstWatchStarted = waitForBootWindow === undefined;
  const bootWorkspaceIds: Promise<Set<string>> = waitForBootWindow
    ? workspaceList()
        .then((list) => new Set(list.map((ws) => ws.id)))
        .catch(() => new Set<string>())
    : Promise.resolve(new Set<string>());
  const watchers = new Map<string, DirWatcherHandle>();
  const watchBudgets = new Map<string, WatchBudget>();
  const chokidarWatchers = new Map<string, FSWatcher>();
  /** Closes each root's initial-scan step; a root stopped before `ready` closes it too. */
  const scanEnds = new Map<string, () => void>();
  const watcherEntries = new Map<string, WorkspaceEntry[]>();
  const watcherIndexes = new Map<string, ContainingPathIndex<WorkspaceEntry>>();
  /** Per-watcher cache of resolved canonical root paths, reused across index rebuilds. */
  const watcherCanonicalRoots = new Map<string, Map<string, string>>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const debounceMaxWaitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const readmitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const readmitInFlight = new Set<string>();
  const pendingPaths = new Map<string, { paths: Set<string>; truncated: boolean }>();
  const workspaceBase = nodePath.resolve(resolveWorkspaceBase());
  const snapshotDir =
    deps.snapshotDir === null
      ? null
      : (deps.snapshotDir ?? nodePath.join(resolvePlayerOneStateDir(), "watcher-snapshots"));
  function findWatcherRootForBinding(indexedRoot: string, workspaceId?: string): string | null {
    if (workspaceId) {
      for (const [root, entries] of watcherEntries.entries()) {
        if (entries.some((ws) => ws.id === workspaceId)) {
          return root;
        }
      }
    }
    let bestRoot: string | null = null;
    for (const root of watchers.keys()) {
      if (isWithin(root, indexedRoot) && (!bestRoot || root.length > bestRoot.length)) {
        bestRoot = root;
      }
    }
    return bestRoot;
  }

  const foldNotifier: FoldChangeNotifier = createFoldChangeNotifier(logger, {
    onIdle: () => {
      for (const handle of watchers.values()) {
        handle.notifyQuiescent();
      }
    },
    onDeliveryFailure: (info) => {
      const targetRoot = findWatcherRootForBinding(
        info.indexedRoot,
        info.target.kind === "workspace" ? info.target.workspaceId : undefined,
      );
      if (targetRoot) {
        watchers.get(targetRoot)?.freezeSnapshots("delivery-failed", info.key);
      }
    },
  });

  /** Fold projects this watcher found gone (`queueCatchupFoldReindexes`), by endpoint. */
  const goneFoldProjects = new Set<string>();

  /**
   * Queue one bounded incremental (`force: false`) Fold reindex per affected
   * Fold project under `root`. When `failedBindings` is supplied (from a
   * scoped Fold delivery failure), ONLY those exact `ws:<id>` / `ms:<slug>`
   * project(s) are reindexed — never every project under `root`. Runs off the
   * main thread in async slices of 2 projects at a time and never passes
   * `force: true` (`D-1202-watcher-plan-yes`).
   */
  async function queueCatchupIncrementalReindex(root: string, failedBindings?: readonly string[]): Promise<boolean> {
    const projectIds = new Set<string>();
    if (failedBindings && failedBindings.length > 0) {
      const wsIds = new Set<string>();
      const msSlugs = new Set<string>();
      for (const key of failedBindings) {
        if (key.startsWith("ws:")) {
          wsIds.add(key.slice(3));
        } else if (key.startsWith("ms:")) {
          msSlugs.add(key.slice(3));
        }
      }
      for (const ws of watcherEntries.get(root) ?? []) {
        if (wsIds.has(ws.id) && ws.foldProjectId) {
          projectIds.add(ws.foldProjectId);
          wsIds.delete(ws.id);
        }
      }
      for (const missingWsId of wsIds) {
        try {
          const ws = await workspaceGet(missingWsId);
          if (ws?.foldProjectId) {
            projectIds.add(ws.foldProjectId);
          }
        } catch {
          // Best-effort lookup.
        }
      }
      if (msSlugs.size > 0) {
        try {
          const mod = await import("../knowledge/memory-systems.js");
          for (const row of mod.listMemorySystems()) {
            if (msSlugs.has(row.slug) && row.fold_project_id) {
              projectIds.add(row.fold_project_id);
            }
          }
        } catch {
          // Best-effort memory-system lookup.
        }
      }
    } else {
      for (const ws of watcherEntries.get(root) ?? []) {
        if (ws.foldProjectId) {
          projectIds.add(ws.foldProjectId);
        }
      }
      try {
        const mod = await import("../knowledge/memory-systems.js");
        for (const row of mod.listMemorySystems()) {
          if (!row.fold_project_id) {
            continue;
          }
          const indexedRoot = nodePath.resolve(mod.foldIndexedRoot(row.system_root));
          if (isWithin(root, indexedRoot)) {
            projectIds.add(row.fold_project_id);
          }
        }
      } catch {
        // Best-effort memory-system discovery; workspace bindings still collected.
      }
    }

    const ids = [...projectIds];
    if (ids.length === 0) {
      return true;
    }
    if (deps.queueIncrementalFoldReindex) {
      return deps.queueIncrementalFoldReindex(root, ids);
    }

    const { getFoldBaseUrl, getFoldClient, isFoldConfigured } = await import("../knowledge/fold-client.js");
    if (!isFoldConfigured()) {
      return true;
    }
    const client = await getFoldClient();
    if (!client) {
      return true;
    }
    const { reindexFoldProject } = await import("../knowledge/fold-runtime/reindex.js");
    const { markFoldProjectSourcesMissing } = await import("../context-sources/availability.js");

    return queueCatchupFoldReindexes({
      projectIds: ids,
      endpointUrl: getFoldBaseUrl() ?? "",
      reindex: (projectId) => reindexFoldProject(client, projectId, { force: false }),
      goneProjects: goneFoldProjects,
      markMissing: markFoldProjectSourcesMissing,
      logger,
    });
  }

  function rebuildWatcherIndex(root: string): void {
    const entries = watcherEntries.get(root);
    if (!entries) {
      watcherIndexes.delete(root);
      watcherCanonicalRoots.delete(root);
      recomputeWatchIgnoreOverlaps();
      return;
    }
    const prevCache = watcherCanonicalRoots.get(root);
    const nextCache = new Map<string, string>();
    const resolveCachedRoot = (localPath: string): string => {
      const cached = nextCache.get(localPath) ?? prevCache?.get(localPath);
      if (cached !== undefined) {
        nextCache.set(localPath, cached);
        return cached;
      }
      const canonical = resolveCanonicalPathSync(localPath);
      nextCache.set(localPath, canonical);
      return canonical;
    };
    watcherIndexes.set(
      root,
      createContainingPathIndex(entries, (entry) => entry.localPath, {
        resolveCanonicalRoot: resolveCachedRoot,
      }),
    );
    watcherCanonicalRoots.set(root, nextCache);
    recomputeWatchIgnoreOverlaps();
  }

  // -- Memory-system root cache ---------------------------------------------
  let msEntries: MemorySystemEntry[] = [];
  let msIndex: ContainingPathIndex<MemorySystemEntry> = createContainingPathIndex<MemorySystemEntry>(
    [],
    (entry) => entry.indexedRoot,
  );
  let msLoadedAt = 0;
  let msRefreshing = false;

  // -- Custom watchIgnore overlap tracking (confirm, never lock down) -------
  let watchIgnoreOverlaps: WatchIgnoreOverlap[] = [];
  const warnedOverlaps = new Set<string>();

  function recomputeWatchIgnoreOverlaps(): void {
    if (!customWatchIgnore || customWatchIgnore.patterns.length === 0) {
      watchIgnoreOverlaps = [];
      return;
    }
    const next: WatchIgnoreOverlap[] = [];
    const seen = new Set<string>();
    const record = (root: string, kind: WatchIgnoreOverlap["kind"], label: string, absTarget: string): void => {
      const rel = relativeWithin(root, absTarget);
      if (!rel || rel === ".") {
        return;
      }
      const normPath = rel.replace(/\\/g, "/");
      const segments = normPath.split("/").filter(Boolean);
      const rule = customWatchIgnore.matchingRuleForSegments(segments);
      if (!rule) {
        return;
      }
      const key = `${rule}\0${kind}\0${label}\0${normPath}`;
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      next.push({ rule, kind, label, path: normPath });
      if (!warnedOverlaps.has(key)) {
        warnedOverlaps.add(key);
        logger?.warn?.(
          `[workspace-watcher] workspaces.watchIgnore rule ${JSON.stringify(rule)} covers ${kind} ` +
            `"${label}" (${normPath}); live watch events for this target are suppressed`,
        );
      }
    };

    for (const [root, entries] of watcherEntries.entries()) {
      for (const ws of entries) {
        const wsKind: WatchIgnoreOverlap["kind"] = ws.foldProjectId ? "fold-workspace" : "workspace";
        record(root, wsKind, ws.id, ws.localPath);
        if (ws.foldProjectId && ws.foldSubdir) {
          record(root, "fold-workspace", ws.id, nodePath.join(ws.localPath, ws.foldSubdir));
        }
      }
      for (const ms of msEntries) {
        record(root, "memory-system", ms.slug, ms.indexedRoot);
      }
    }
    watchIgnoreOverlaps = next;
  }

  function refreshMemorySystems(force = false): void {
    if (msRefreshing) {
      return;
    }
    if (!force && Date.now() - msLoadedAt < MS_CACHE_TTL_MS) {
      return;
    }
    msRefreshing = true;
    import("../knowledge/memory-systems.js")
      .then((mod) => {
        const nextEntries: MemorySystemEntry[] = mod.listMemorySystems().map((r) => ({
          slug: r.slug,
          indexedRoot: nodePath.resolve(mod.foldIndexedRoot(r.system_root)),
          foldProjectId: r.fold_project_id ?? null,
        }));
        msEntries = nextEntries;
        msIndex = createContainingPathIndex(nextEntries, (entry) => entry.indexedRoot);
        msLoadedAt = Date.now();
        recomputeWatchIgnoreOverlaps();
      })
      .catch((err) => {
        logger?.warn?.(
          `[workspace-watcher] memory-system cache refresh failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        msRefreshing = false;
      });
  }

  function flushDebounce(workspaceId: string): void {
    const idleTimer = debounceTimers.get(workspaceId);
    if (idleTimer) {
      clearTimeout(idleTimer);
      debounceTimers.delete(workspaceId);
    }
    const maxTimer = debounceMaxWaitTimers.get(workspaceId);
    if (maxTimer) {
      clearTimeout(maxTimer);
      debounceMaxWaitTimers.delete(workspaceId);
    }
    const pending = pendingPaths.get(workspaceId);
    pendingPaths.delete(workspaceId);
    const paths = pending ? [...pending.paths] : [];
    logger?.info?.(`[workspace-watcher] fs change detected workspace=${workspaceId}`);
    emitWorkspaceFilesUpdated(workspaceId, {
      action: "fs_change",
      origin: "watcher",
      ...(paths.length === 1 ? { path: paths[0] } : {}),
      ...(paths.length > 1 ? { paths } : {}),
      ...(pending?.truncated ? { pathsTruncated: true } : {}),
    });
  }

  function scheduleDebounce(workspace: WorkspaceEntry, matchedRelative: string): void {
    const workspaceId = workspace.id;
    const relativePath = matchedRelative.replace(/\\/g, "/");
    if (relativePath && relativePath !== ".") {
      const pending = pendingPaths.get(workspaceId) ?? { paths: new Set<string>(), truncated: false };
      if (pending.paths.size < MAX_EVENT_PATHS) {
        pending.paths.add(relativePath);
      } else {
        pending.truncated = true;
      }
      pendingPaths.set(workspaceId, pending);
    }
    const existing = debounceTimers.get(workspaceId);
    if (existing) {
      clearTimeout(existing);
    }
    debounceTimers.set(
      workspaceId,
      setTimeout(() => flushDebounce(workspaceId), debounceMs),
    );
    // Cap continuous-write starvation (e.g. a multi-minute backup copy resetting
    // the 3 s idle debounce so unrelated edits in the same workspace wait until
    // the copy finishes).
    if (!debounceMaxWaitTimers.has(workspaceId) && debounceMaxWaitMs > 0) {
      debounceMaxWaitTimers.set(
        workspaceId,
        setTimeout(() => flushDebounce(workspaceId), debounceMaxWaitMs),
      );
    }
  }

  /**
   * Bounded re-admission of paths refused while a watch root's chokidar budget
   * was full. Never performs a full rescan: drains only the recorded refused
   * paths in small slices as deletions free budget slots.
   */
  function scheduleReadmit(root: string): void {
    if (stopped || readmitTimers.has(root)) {
      return;
    }
    const timer = setTimeout(() => {
      readmitTimers.delete(root);
      void drainReadmitSlice(root);
    }, readmitDebounceMs);
    timer.unref?.();
    readmitTimers.set(root, timer);
  }

  async function drainReadmitSlice(root: string): Promise<void> {
    if (stopped || readmitInFlight.has(root)) {
      return;
    }
    const watcher = chokidarWatchers.get(root);
    const budget = watchBudgets.get(root);
    if (!watcher || !budget || budget.pendingReadmit === 0 || typeof watcher.add !== "function") {
      return;
    }
    const candidates = budget.drainRefused(READMIT_SLICE_SIZE);
    if (candidates.length === 0) {
      return;
    }
    readmitInFlight.add(root);
    let addedCount = 0;
    try {
      const existing: string[] = [];
      for (const absPath of candidates) {
        if (stopped || chokidarWatchers.get(root) !== watcher) {
          return;
        }
        try {
          await fs.promises.lstat(absPath);
          existing.push(absPath);
        } catch {
          // Path was deleted while waiting for room.
        }
      }
      if (stopped || chokidarWatchers.get(root) !== watcher) {
        return;
      }
      if (existing.length > 0) {
        watcher.add(existing);
        addedCount = existing.length;
        logger?.info?.(
          `[workspace-watcher] re-admitted ${existing.length} previously refused path(s) for root=${root} ` +
            `(remaining queued=${budget.pendingReadmit})`,
        );
      }
    } finally {
      readmitInFlight.delete(root);
    }
    if (!stopped && budget.pendingReadmit > 0 && budget.size < budget.maxEntries) {
      if (addedCount > 0) {
        // Give chokidar a beat to walk and admit the slice before draining more.
        scheduleReadmit(root);
      } else {
        setImmediate(() => {
          void drainReadmitSlice(root);
        });
      }
    }
  }

  function startWatcher(root: string, entries: WorkspaceEntry[]): void {
    if (watchers.has(root)) {
      return;
    }
    if (!fs.existsSync(root)) {
      return;
    }

    // The first attach/walk is a named late step until `ready` (#64), opened
    // before the watch starts.
    const endScan = bootOpenLateStep(WORKSPACE_WATCH_SCAN_STEP);
    try {
      const canonicalRoot = resolveCanonicalPathSync(root);
      const scanStartedAt = Date.now();

      const handleEvent = (event: DirWatchEvent): void => {
        const changed = nodePath.resolve(event.path);
        const wsIndex = watcherIndexes.get(root);
        if (!wsIndex) {
          return;
        }

        const isFileRemoval = event.type === "delete";
        const { canonical: canonicalChanged, isDirectory: isDirEvent } = resolveWatcherCandidateInfo(
          root,
          canonicalRoot,
          changed,
          event,
        );

        // Memory-system fold bindings: matched on the system's indexed root,
        // independent of any workspace match — a system registered at an
        // explicit path may not correspond to a workspaces row at all.
        refreshMemorySystems();
        const msMatch = msIndex.match(changed, { excludeSelf: true, canonicalCandidate: canonicalChanged });
        const ms = msMatch?.entry ?? null;

        const matched = wsIndex.match(changed, { canonicalCandidate: canonicalChanged });
        const ws = matched?.entry ?? null;
        // The one remainder, measured against the spelling that matched.
        const relFromWs = matched ? matched.relative.replace(/\\/g, "/") : "";
        if (matched) {
          scheduleDebounce(matched.entry, matched.relative);
        }

        if (ms && !isDirEvent) {
          // Shared legacy bindings (0.2.2 bound engrams to the agent's own
          // corpus project): the workspace path below notifies the same
          // project with the same relative paths — skip the duplicate.
          const sharedWithWorkspace = !!ws?.foldProjectId && ms.foldProjectId === ws.foldProjectId;
          if (!sharedWithWorkspace) {
            if (isFileRemoval) {
              foldNotifier.recordMemorySystemRemoval(ms.slug, ms.indexedRoot, changed, msMatch?.relative);
            } else {
              foldNotifier.recordMemorySystemChange(ms.slug, ms.indexedRoot, changed, msMatch?.relative);
            }
          }
        }

        if (!ws) {
          return;
        }

        // plan.md detection: any plan.md write under a job's basePath fires
        // the per-job planUpdatedAt update so the UI Plan tab gates open.
        if (nodePath.basename(changed) === "plan.md") {
          const basePath = nodePath.posix.dirname(relFromWs);
          const planBasePath = basePath === "." ? "" : basePath;
          updatePlanTimestampForWorkspace(ws.localPath, planBasePath).catch((err) => {
            logger?.warn?.(
              `[workspace-watcher] plan.md trigger failed for ws=${ws.id} basePath=${planBasePath}: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }

        // Only notify Fold for workspaces that have a Fold project attached,
        // and skip changes inside jobs/ directories (job data should not be indexed).
        if (ws.foldProjectId && !isDirEvent) {
          const rel = relFromWs;
          if (rel.startsWith("jobs/") || rel === "jobs") {
            return;
          }
          let indexedRoot = ws.localPath;
          let relForFold = rel;
          if (ws.foldSubdir) {
            const subdir = ws.foldSubdir.replace(/^\/+|\/+$/g, "");
            // path-comparison-allow: two already-relative strings -- the
            // configured foldSubdir against the remainder wsIndex.match
            // returned. No absolute path, no second route.
            if (rel !== subdir && !rel.startsWith(subdir + "/")) {
              return;
            }
            if (rel === subdir) {
              return;
            }
            relForFold = rel.slice(subdir.length + 1);
            indexedRoot = nodePath.join(ws.localPath, subdir);
          }
          if (isFileRemoval) {
            foldNotifier.recordRemoval(ws.id, indexedRoot, changed, relForFold);
          } else {
            foldNotifier.recordChange(ws.id, indexedRoot, changed, "change", relForFold);
          }
        }
      };

      const hasCustomIgnore = customWatchIgnore !== null && customWatchIgnore.patterns.length > 0;
      const watcher = watchDirectory({
        root,
        canonicalRoot,
        backend: deps.backend,
        parcelLoader: deps.parcelLoader,
        ...(hasCustomIgnore
          ? {
              isIgnoredRelative: (rel: string) => isWorkspaceIgnoredRelativePath(rel, customWatchIgnore),
              ignorePatterns: buildParcelWatcherIgnorePatterns(customWatchIgnore),
            }
          : {}),
        ...(snapshotDir
          ? {
              snapshot: {
                dir: snapshotDir,
                isQuiescent: () => foldNotifier.isQuiescent?.() ?? true,
                getFailureSeq: () => foldNotifier.failureSeq?.() ?? 0,
                onReplayCapExceeded: ({ failedBindings }) => queueCatchupIncrementalReindex(root, failedBindings),
              },
            }
          : {}),
        logger,
        onBatch: (batch) => {
          for (const ev of batch) {
            handleEvent(ev);
          }
        },
        createChokidarFallback: (fallbackRoot, onEvent, onReady, onError) => {
          const ignored = makeWatchIgnoreFilter(fallbackRoot, {
            maxEntries: maxEntriesPerRoot,
            maxRefusedQueue: maxRefusedQueuePerRoot,
            extraIgnore: customWatchIgnore ?? undefined,
            onExhausted: ({ maxEntries, firstRefused, largest }) => {
              const areas = largest.map((a) => `${a.area} (${a.entries})`).join(", ");
              logger?.warn?.(
                `[workspace-watcher] root=${fallbackRoot} reached its budget of ${maxEntries} files and folders; ` +
                  `new paths are not watched until some are deleted. First refused: ${firstRefused}. Largest areas: ${areas}`,
              );
            },
            onReadmitOverflow: ({ maxRefusedQueue, firstDropped }) => {
              logger?.warn?.(
                `[workspace-watcher] root=${fallbackRoot} refused-path queue full (${maxRefusedQueue}); ` +
                  `additional refused paths cannot be auto-re-admitted — restart the gateway after clearing space ` +
                  `(first dropped: ${firstDropped})`,
              );
            },
            onRoomAvailable: () => {
              scheduleReadmit(root);
            },
          });
          const budget = ignored.budget;
          const rawWatcher: FSWatcher = chokidar.watch(fallbackRoot, workspaceWatchOptions(ignored));
          if (!stopped) {
            if (budget) {
              watchBudgets.set(root, budget);
            }
            chokidarWatchers.set(root, rawWatcher);
          }
          rawWatcher.on("ready", onReady);
          rawWatcher.on("error", onError);
          rawWatcher.on("all", (eventType: string, changedPath: string) => {
            if (eventType === "ready" || eventType === "raw" || eventType === "error") {
              return;
            }
            if (eventType === "unlink" || eventType === "unlinkDir") {
              budget?.release(changedPath);
            }
            const type =
              eventType === "unlink" || eventType === "unlinkDir"
                ? "delete"
                : eventType === "add" || eventType === "addDir"
                  ? "create"
                  : "update";
            const isDirectory = eventType === "addDir" || eventType === "unlinkDir";
            onEvent({ type, path: changedPath, isDirectory });
          });
          return { watcher: rawWatcher, budget };
        },
        onError: (err, info) => {
          const tag = info.overflow ? " [overflow]" : info.enospc ? " [ENOSPC]" : "";
          logger?.warn?.(`[workspace-watcher] watcher error${tag} root=${root}: ${err.message}`);
        },
      });
      scanEnds.set(root, endScan);
      void watcher.ready.then(() => {
        endScan();
        scanEnds.delete(root);
        if (stopped || watchers.get(root) !== watcher) {
          return;
        }
        const st = watcher.state();
        logger?.info?.(
          `[workspace-watcher] initial scan done root=${root} entries=${st.entries} ` +
            `refused=${st.refused} backend=${st.backend} in ${Date.now() - scanStartedAt}ms`,
        );
      });
      watchers.set(root, watcher);
      watcherEntries.set(root, entries);
      rebuildWatcherIndex(root);
      logger?.info?.(`[workspace-watcher] watching root=${root} (${entries.length} workspaces)`);
    } catch (err) {
      endScan();
      scanEnds.delete(root);
      logger?.warn?.(
        `[workspace-watcher] failed to watch root=${root}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function stopWatcher(root: string): void {
    // A watch closed before its `ready` never emits it.
    scanEnds.get(root)?.();
    scanEnds.delete(root);
    const readmit = readmitTimers.get(root);
    if (readmit) {
      clearTimeout(readmit);
      readmitTimers.delete(root);
    }
    const watcher = watchers.get(root);
    if (watcher) {
      try {
        watcher.close().catch(() => {});
      } catch {
        /* ignore */
      }
      watchers.delete(root);
    }
    watchBudgets.delete(root);
    chokidarWatchers.delete(root);
    watcherEntries.delete(root);
    watcherIndexes.delete(root);
    watcherCanonicalRoots.delete(root);
  }

  function setupWatchers(workspaces: WorkspaceEntry[]): void {
    // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: `stopWatcher` deletes from the map it is walking.
    for (const root of [...watchers.keys()]) {
      stopWatcher(root);
    }

    const baseEntries: WorkspaceEntry[] = [];
    const customPaths: WorkspaceEntry[] = [];

    for (const ws of workspaces) {
      const resolved = nodePath.resolve(ws.localPath);
      if (isSkipped(resolved)) {
        continue;
      }
      const entry = { ...ws, localPath: resolved };

      // Through the canon API: the base is resolver-derived and the rows are
      // persisted, so before this an existing workspace was classified as a
      // custom path and given a watcher of its own.
      if (isWithin(workspaceBase, resolved)) {
        baseEntries.push(entry);
      } else {
        customPaths.push(entry);
      }
    }

    // One watcher for the workspace base directory
    if (baseEntries.length > 0) {
      startWatcher(workspaceBase, baseEntries);
    }

    // For custom paths, consolidate: if workspace A's path is a parent of
    // workspace B's path, watch A and assign B to it. This handles the
    // default workspace (e.g. /GoogleDrive/Mai) containing job workspaces
    // (e.g. /GoogleDrive/Mai/jobs/2026/Mar/foo).
    customPaths.sort((a, b) => a.localPath.length - b.localPath.length);
    const roots = new Map<string, WorkspaceEntry[]>();

    for (const entry of customPaths) {
      let assigned = false;
      for (const [root, entries] of roots) {
        const relative = relativeWithin(root, entry.localPath);
        if (relative !== null && relative !== "") {
          entries.push(entry);
          assigned = true;
          break;
        }
      }
      if (!assigned) {
        roots.set(entry.localPath, [entry]);
      }
    }

    for (const [root, entries] of roots) {
      startWatcher(root, entries);
    }
  }

  /** Drop every registration for a workspace id, so re-adding it cannot leave
   *  a duplicate behind. Removes all matches rather than the first: a process
   *  that has already accumulated duplicates heals on the next update. Returns
   *  any still-active watch roots whose entries changed. */
  function forgetWorkspace(id: string, options?: { deferRebuild?: boolean }): Set<string> {
    const emptied: string[] = [];
    const dirtyRoots = new Set<string>();
    for (const [root, entries] of watcherEntries) {
      let kept = 0;
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].id !== id) {
          entries[kept++] = entries[i];
        }
      }
      if (kept === entries.length) {
        continue;
      }
      entries.length = kept;
      if (kept === 0 && root !== workspaceBase) {
        emptied.push(root);
      } else {
        dirtyRoots.add(root);
      }
    }
    // stopWatcher() deletes from watcherEntries, so collect before mutating.
    for (const root of emptied) {
      stopWatcher(root);
    }
    if (!options?.deferRebuild) {
      for (const root of dirtyRoots) {
        rebuildWatcherIndex(root);
      }
    }
    return dirtyRoots;
  }

  function addWorkspace(ws: WorkspaceEntry): void {
    const resolved = nodePath.resolve(ws.localPath);

    // A workspace is registered once, under exactly one root. This re-add path
    // runs on every `workspace.updated` event, and a scheduled workspace sync
    // emits one every 60s whether or not it moved a file -- so pushing
    // unconditionally grew the root's array by one entry per minute for the
    // life of the process. That array is indexed for O(depth) matching on every
    // filesystem event, so dropping duplicates keeps both the index and memory
    // bounded. Deferring the rebuild until after re-insertion also avoids
    // rebuilding the same root twice per update (and re-resolves only the
    // updated workspace's root via `watcherCanonicalRoots`).
    const dirtyRoots = forgetWorkspace(ws.id, { deferRebuild: true });
    if (isSkipped(resolved)) {
      for (const root of dirtyRoots) {
        rebuildWatcherIndex(root);
      }
      return;
    }
    const entry = { ...ws, localPath: resolved };

    // Check if any existing watcher already covers this path
    for (const [root, entries] of watcherEntries) {
      if (isWithin(root, resolved)) {
        entries.push(entry);
        // Refresh only the updated workspace's canonical root in case its
        // symlink changed; all other roots under `root` reuse cached keys.
        watcherCanonicalRoots.get(root)?.delete(resolved);
        dirtyRoots.add(root);
        for (const dirtyRoot of dirtyRoots) {
          rebuildWatcherIndex(dirtyRoot);
        }
        return;
      }
    }

    for (const dirtyRoot of dirtyRoots) {
      rebuildWatcherIndex(dirtyRoot);
    }
    // New individual watcher
    startWatcher(resolved, [entry]);
  }

  // -- Domain event listener ------------------------------------------------
  function watchUpdatedWorkspace(workspaceId: string): void {
    workspaceGet(workspaceId)
      .then((ws) => {
        if (!stopped && ws?.localPath && ws.kind !== "files") {
          addWorkspace({
            id: ws.id,
            localPath: ws.localPath,
            foldProjectId: ws.foldProjectId,
            foldSubdir: ws.foldSubdir,
          });
        }
      })
      .catch(() => undefined);
  }

  const unsubscribe = subscribeDomainEvents((event) => {
    if (event.type === "workspace.updated" && event.workspaceId) {
      const workspaceId = event.workspaceId;
      if (firstWatchStarted) {
        watchUpdatedWorkspace(workspaceId);
      } else {
        void bootWorkspaceIds.then((atBoot) => {
          if (!firstWatchStarted && !stopped && !atBoot.has(workspaceId)) {
            watchUpdatedWorkspace(workspaceId);
          }
        });
      }
    }
    // Registry changed (create / attach / heal / delete) — re-read the
    // memory-system roots so new bindings notify without waiting out the TTL.
    if (event.type === "memory_systems.updated") {
      refreshMemorySystems(true);
    }
  });

  // -- Initial setup --------------------------------------------------------
  // With a boot wait the list is read AFTER it, so a workspace created during
  // the boot is in it: `setupWatchers` replaces whatever `addWorkspace`
  // started meanwhile with watchers for the whole list.
  refreshMemorySystems(true);
  const bootWait: Promise<BootWindowWait | null> = waitForBootWindow ? waitForBootWindow() : Promise.resolve(null);
  bootWait
    .then(async (waited) => ({ waited, workspaces: stopped ? null : await workspaceList() }))
    .then(({ waited, workspaces }) => {
      if (stopped || workspaces === null) {
        return;
      }
      const valid: WorkspaceEntry[] = [];
      for (const ws of workspaces) {
        // Skip agent config directories -- they don't need watching or indexing
        if (ws.kind === "files") {
          continue;
        }
        if (ws.localPath && fs.existsSync(ws.localPath)) {
          valid.push({
            id: ws.id,
            localPath: ws.localPath,
            foldProjectId: ws.foldProjectId,
            foldSubdir: ws.foldSubdir,
          });
        }
      }
      setupWatchers(valid);
      firstWatchStarted = true;
      const after = waited ? ` after the boot (waited ${waited.waitedMs}ms, ${waited.reason})` : "";
      logger?.info?.(
        `[workspace-watcher] started: ${watchers.size} watchers covering ${valid.length} workspaces${after}`,
      );
    })
    .catch((err) => {
      logger?.warn?.(
        `[workspace-watcher] failed to list workspaces: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

  return {
    stop() {
      stopped = true;
      unsubscribe();
      foldNotifier.stop();
      // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: `stopWatcher` deletes from the map it is walking.
      for (const root of [...watchers.keys()]) {
        stopWatcher(root);
      }
      for (const timer of debounceTimers.values()) {
        clearTimeout(timer);
      }
      debounceTimers.clear();
      for (const timer of debounceMaxWaitTimers.values()) {
        clearTimeout(timer);
      }
      debounceMaxWaitTimers.clear();
      for (const timer of readmitTimers.values()) {
        clearTimeout(timer);
      }
      readmitTimers.clear();
      pendingPaths.clear();
    },
    stats() {
      let workspaceCount = 0;
      for (const entries of watcherEntries.values()) {
        workspaceCount += entries.length;
      }
      const backends = new Set<DirWatcherBackend>();
      let degraded = false;
      let overflowCount = 0;
      const fallbackReasons: string[] = [];
      const catchup: Array<{ root: string } & DirWatcherCatchupInfo> = [];
      let totalEntries = 0;
      let totalMaxEntries = 0;
      let totalRefused = 0;
      let totalPendingReadmit = 0;
      let totalReadmitOverflow = 0;
      let budgetExhausted = false;
      let hasBudget = false;
      const roots = [...watcherEntries.entries()].map(([root, entries]) => {
        const st = watchers.get(root)?.state();
        if (st) {
          backends.add(st.backend);
          if (st.degraded) {
            degraded = true;
          }
          overflowCount += st.overflowCount;
          if (st.fallbackReason) {
            fallbackReasons.push(`${root}: ${st.fallbackReason}`);
          }
          if (
            st.catchup &&
            (st.catchup.status === "reindex-queued" ||
              st.catchup.status === "reindex-failed" ||
              st.catchup.status === "diff-failed" ||
              (st.catchup.status === "replayed" && st.catchup.eventCount > 0))
          ) {
            catchup.push({ root, ...st.catchup });
          }
        }
        const budget = watchBudgets.get(root);
        if (budget) {
          hasBudget = true;
          totalEntries += budget.size;
          totalMaxEntries += budget.maxEntries;
          totalRefused += budget.refused;
          totalPendingReadmit += budget.pendingReadmit;
          totalReadmitOverflow += budget.readmitOverflow;
          if (budget.exhausted) {
            budgetExhausted = true;
            degraded = true;
          }
        }
        return {
          root,
          workspaces: entries.length,
          entries: budget?.size ?? st?.entries,
          refused: budget?.refused ?? st?.refused,
        };
      });
      const backend: WorkspaceWatcherStats["backend"] =
        backends.size === 0 ? undefined : backends.size === 1 ? [...backends][0] : "mixed";
      return {
        watcherCount: watchers.size,
        workspaceCount,
        ...(backend ? { backend } : {}),
        degraded,
        overflowCount,
        ...(fallbackReasons.length > 0 ? { fallbackReasons } : {}),
        ...(catchup.length > 0 ? { catchup } : {}),
        ...(hasBudget
          ? {
              budgetExhausted,
              entries: totalEntries,
              maxEntries: totalMaxEntries,
              refused: totalRefused,
              pendingReadmit: totalPendingReadmit,
              readmitOverflow: totalReadmitOverflow,
            }
          : {}),
        ...(inotifyQueueLimitLow ? { inotifyQueueLimitLow } : {}),
        roots,
        ...(customWatchIgnore && customWatchIgnore.patterns.length > 0
          ? {
              watchIgnore: {
                patterns: [...customWatchIgnore.patterns],
                overlaps: watchIgnoreOverlaps.map((o) => ({ ...o })),
              },
            }
          : {}),
        foldNotifier: foldNotifier.stats(),
      };
    },
  };
}

/**
 * Did Fold answer that the project does not exist? Only its own "Project not
 * found" 404 counts: an outage, a timeout or a route an older Fold lacks says
 * nothing about whether the project is still there.
 */
function isFoldProjectNotFound(error: unknown): boolean {
  return (
    error instanceof Error && (error as { status?: unknown }).status === 404 && /project not found/i.test(error.message)
  );
}

/**
 * Queue one incremental Fold reindex per project for a watcher catch-up, two
 * at a time. Returns false while any project still needs another try, which
 * keeps the watcher's snapshot frozen and its retry (backing off to 10 min)
 * running.
 *
 * A project Fold reports gone is not a failure to retry: before this, a
 * workspace bound to a deleted Fold project was retried every backoff step
 * for as long as the gateway ran. It is logged once, its sources on this
 * endpoint are marked `missing` (`markFoldProjectSourcesMissing`), and later
 * catch-ups skip it until a restart. The availability sweep still re-reads
 * the project list and puts a source that comes back to `ok`.
 */
export async function queueCatchupFoldReindexes(params: {
  projectIds: readonly string[];
  /** The endpoint the reindex calls go to. */
  endpointUrl: string;
  reindex: (projectId: string) => Promise<unknown>;
  /** Projects found gone so far, kept by the caller across catch-ups. */
  goneProjects: Set<string>;
  markMissing: (projectId: string, endpointUrl: string) => unknown;
  logger?: PluginLogger;
}): Promise<boolean> {
  const goneKey = (projectId: string) => `${params.endpointUrl}\n${projectId}`;
  const ids = params.projectIds.filter((projectId) => !params.goneProjects.has(goneKey(projectId)));
  let allQueued = true;
  const CONCURRENCY = 2;
  for (let i = 0; i < ids.length; i += CONCURRENCY) {
    const slice = ids.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(slice.map((projectId) => params.reindex(projectId)));
    for (let j = 0; j < results.length; j++) {
      const res = results[j];
      if (res.status === "fulfilled") {
        continue;
      }
      const projectId = slice[j];
      if (isFoldProjectNotFound(res.reason)) {
        params.goneProjects.add(goneKey(projectId));
        try {
          params.markMissing(projectId, params.endpointUrl);
        } catch {
          // Best effort: the availability sweep marks it on its next run.
        }
        params.logger?.warn?.(
          `[workspace-watcher] Fold project=${projectId} no longer exists (404); catch-up reindex skips it until restart and its source is marked missing`,
        );
        continue;
      }
      allQueued = false;
      params.logger?.warn?.(
        `[workspace-watcher] catch-up incremental reindex failed for project=${projectId}: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`,
      );
    }
  }
  return allQueued;
}
