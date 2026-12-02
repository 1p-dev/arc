import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import { isWithin, relativeWithin } from "../canon/paths.js";
import type { PluginLogger } from "../plugins/types.js";
import { buildParcelWatcherIgnorePatterns, isWorkspaceIgnoredRelativePath } from "../workspaces/watch-ignore.js";

/**
 * Native directory watcher adapter (`@parcel/watcher`) with bounded `chokidar`
 * fallback, Linux folder create/move/delete expansion, and commit-barriered
 * restart snapshots (`writeSnapshot` / `getEventsSince`).
 *
 * Key properties:
 * - Watches folders off the main thread in coalesced native batches (inotify on
 *   Linux, FSEvents on macOS, ReadDirectoryChangesW on Windows) and delivers
 *   large bursts in event-loop-friendly slices so a 50k-file delete never
 *   stalls the gateway.
 * - On Linux, `@parcel/watcher` 2.6.0's `InotifyBackend` does not crawl newly
 *   created/moved-in directories or watch their subdirectories, and collapses a
 *   deleted/moved-out directory into a single `delete:<dir>` event. This
 *   adapter seeds an in-memory directory tree from parcel's already-built
 *   `DirTree` (zero extra disk walk), asynchronously walks newly created
 *   directories in bounded slices while attaching sub-subscriptions to their
 *   subdirectories, and expands directory deletes into per-file delete events.
 * - Note on Linux `IN_Q_OVERFLOW`: `@parcel/watcher` 2.6.0 silently ignores
 *   `IN_Q_OVERFLOW` inside `InotifyBackend::handleEvents` (no error callback).
 *   Changes missed during a kernel queue overflow are recovered on restart via
 *   `getEventsSince`; hosts should raise `fs.inotify.max_queued_events >= 65536`.
 * - Restart snapshots commit ONLY through a two-phase quiescence barrier (write
 *   temp file, wait past parcel's 500 ms C++ debounce, rename only when no live
 *   events, queue slices, dir expansions, pending/in-flight/retrying Fold
 *   batches, or delivery failures occurred). `close()` never writes a snapshot.
 * - Above {@link DEFAULT_MAX_REPLAY_EVENTS} (10,000), or on a failed diff,
 *   delegates to `onReplayCapExceeded` (bounded incremental Fold reindex); on
 *   failure, freezes snapshot commits and retries with exponential backoff so
 *   missed changes are never silently dropped (`D-1202-watcher-plan-yes`).
 */

export type DirWatcherBackend = "parcel-watcher" | "chokidar-fallback";
export type DirWatcherBackendPreference = "auto" | "parcel-watcher" | "chokidar";
export type DirWatchEventKind = "create" | "update" | "delete";

export type DirWatchEvent = {
  type: DirWatchEventKind;
  path: string;
  /** True when the entry is known to be a directory (expanded per-file events have `isDirectory: false`). */
  isDirectory?: boolean;
};

export type DirWatcherCatchupStatus =
  | "none"
  | "baseline"
  | "replayed"
  | "reindex-queued"
  | "reindex-failed"
  | "diff-failed";

export type DirWatcherCatchupInfo = {
  readonly status: DirWatcherCatchupStatus;
  readonly eventCount: number;
  readonly cap?: number;
  readonly at: number;
};

export type DirWatcherState = {
  readonly backend: DirWatcherBackend;
  readonly degraded: boolean;
  readonly fallbackReason?: string;
  /**
   * Count of overflow errors reported by the backend callback. Note: on Linux,
   * `@parcel/watcher` 2.6.0 silently drops `IN_Q_OVERFLOW` inside C++ so this
   * counter stays 0 on inotify queue overflow.
   */
  readonly overflowCount: number;
  readonly entries: number;
  readonly refused: number;
  readonly catchup?: DirWatcherCatchupInfo;
};

export type DirWatcherHandle = {
  readonly root: string;
  readonly ready: Promise<void>;
  state(): DirWatcherState;
  /** Attempt a barrier-checked snapshot commit now (returns false if not quiescent or frozen). */
  writeSnapshotNow(): Promise<boolean>;
  /** Notify the watcher that downstream consumers (e.g. Fold notifier) just became idle. */
  notifyQuiescent(): void;
  /** Freeze snapshot commits until a bounded incremental reindex is queued (retrying with backoff). */
  freezeSnapshots(reason?: "delivery-failed", bindingKey?: string): void;
  close(): Promise<void>;
};

export type ParcelWatcherEvent = {
  path: string;
  type: "create" | "update" | "delete";
};

export type ParcelWatcherSubscription = {
  unsubscribe(): Promise<void>;
};

export type ParcelWatcherModule = {
  subscribe(
    dir: string,
    fn: (err: Error | null, events: ParcelWatcherEvent[]) => unknown,
    opts?: { ignore?: Array<string | RegExp> },
  ): Promise<ParcelWatcherSubscription>;
  writeSnapshot?(
    dir: string,
    snapshot: string,
    opts?: { ignore?: Array<string | RegExp>; backend?: "brute-force" },
  ): Promise<string>;
  getEventsSince?(
    dir: string,
    snapshot: string,
    opts?: { ignore?: Array<string | RegExp> },
  ): Promise<ParcelWatcherEvent[]>;
};

export type ChokidarBudgetLike = {
  readonly size: number;
  readonly refused: number;
  release(p: string): void;
};

export type ChokidarFallbackFactory = (
  root: string,
  onEvent: (event: DirWatchEvent) => void,
  onReady: () => void,
  onError: (err: unknown) => void,
) => {
  watcher: FSWatcher;
  budget?: ChokidarBudgetLike;
};

export type DirWatcherCatchupReason = "cap-exceeded" | "diff-failed" | "stale-snapshot" | "delivery-failed";

export type DirWatcherSnapshotOptions = {
  /** Directory outside workspaces where per-root snapshot files are persisted (e.g. `<stateDir>/watcher-snapshots`). */
  dir: string;
  /** Maximum offline diff events replayed via `onBatch` (default 10,000 per `D-1202-watcher-plan-yes`). */
  maxReplayEvents?: number;
  /**
   * Optional maximum age of an existing snapshot eligible for per-file replay.
   * Disabled by default (undefined) because Linux/Windows `DirTree` diffs do
   * not degrade with age; when set and exceeded, routes through
   * `onReplayCapExceeded` (never silently dropped as a baseline).
   */
  maxAgeMs?: number;
  /** Periodic snapshot refresh interval when events arrived since last write (default 15 min; 0 disables timer). */
  refreshIntervalMs?: number;
  /**
   * Settle wait after `writeSnapshot` to temp file before atomic rename,
   * ensuring events inside parcel's 500 ms C++ debounce window have reached JS
   * (default 600 ms).
   */
  commitSettleMs?: number;
  /** Initial backoff delay (ms) when retrying a failed reindex queue (default 30,000 ms). */
  retryBackoffMs?: number;
  /** Returns true when downstream consumers (e.g. Fold notifier) have no pending, in-flight, or retrying batches. */
  isQuiescent?: () => boolean;
  /** Monotonic counter incremented on any downstream delivery failure/drop; blocks snapshot commit if changed. */
  getFailureSeq?: () => number;
  /**
   * Called when `getEventsSince` exceeds `maxReplayEvents`, fails, or a
   * downstream delivery failure requires catch-up. Must queue one bounded
   * incremental Fold reindex off the main thread and return `true` once queued;
   * if it returns `false` or throws, snapshot commits stay frozen and retry
   * with exponential backoff (`D-1202-watcher-plan-yes`).
   */
  onReplayCapExceeded?: (info: {
    root: string;
    eventCount: number;
    cap: number;
    reason: DirWatcherCatchupReason;
    /** When `reason === "delivery-failed"`, the specific binding key(s) (`ws:<id>` / `ms:<slug>`) that failed delivery. */
    failedBindings?: readonly string[];
  }) => Promise<boolean> | boolean;
};

export type WatchDirectoryOptions = {
  root: string;
  /** Pre-resolved canonical form of `root`, used to key snapshot filenames stably across symlink aliases. */
  canonicalRoot?: string;
  onBatch: (events: readonly DirWatchEvent[]) => void;
  /** Relative-path filter evaluated strictly below `root` (defaults to shared `isWorkspaceIgnoredRelativePath`). */
  isIgnoredRelative?: (relativePath: string) => boolean;
  /** Override native ignore patterns (defaults to `buildParcelWatcherIgnorePatterns()`). */
  ignorePatterns?: Array<string | RegExp>;
  /** Maximum events processed per event-loop turn before yielding via `setImmediate`. */
  batchSliceSize?: number;
  /** Backend selection (`PLAYER_ONE_WATCHER_BACKEND=chokidar` overrides `"auto"`). */
  backend?: DirWatcherBackendPreference;
  /** Optional restart snapshot & offline catch-up configuration. */
  snapshot?: DirWatcherSnapshotOptions;
  /** Injectable `@parcel/watcher` loader (tests). */
  parcelLoader?: () => Promise<ParcelWatcherModule>;
  /** Bounded `chokidar` factory used when falling back or explicitly selecting `chokidar`. */
  createChokidarFallback?: ChokidarFallbackFactory;
  onError?: (err: Error, info: { overflow: boolean; enospc: boolean }) => void;
  logger?: PluginLogger;
};

const DEFAULT_BATCH_SLICE_SIZE = 250;
export const DEFAULT_MAX_REPLAY_EVENTS = 10_000;
const DEFAULT_SNAPSHOT_REFRESH_MS = 15 * 60_000;
const DEFAULT_COMMIT_SETTLE_MS = 600;
const DEFAULT_RETRY_BACKOFF_MS = 30_000;
const MAX_RETRY_BACKOFF_MS = 10 * 60_000;
const DEFAULT_CHOKIDAR_MAX_ENTRIES = 50_000;
const MAX_DIR_EXPAND_DEPTH = 24;
const DIR_EXPAND_YIELD_EVERY = 100;
const SEED_PARSE_YIELD_EVERY = 500;
const DIFF_FILTER_YIELD_EVERY = 1_000;
const LARGE_BURST_RECONCILE_THRESHOLD = 4_000;
const RECONCILE_SETTLE_MS = 200;
const MAX_MOVED_DIR_PREFIXES = 500;
const OVERFLOW_RE = /overflow|IN_Q_OVERFLOW/i;

let defaultParcelPromise: Promise<ParcelWatcherModule> | null = null;
const loggedLoadFailureReasons = new Set<string>();

/** Reset one-time fallback warning dedup state (tests). */
export function resetNativeDirWatcherLogStateForTests(): void {
  loggedLoadFailureReasons.clear();
}

async function loadDefaultParcelWatcher(): Promise<ParcelWatcherModule> {
  if (!defaultParcelPromise) {
    defaultParcelPromise = import("@parcel/watcher").then((mod) => {
      const candidate = (mod as { default?: ParcelWatcherModule } & ParcelWatcherModule).default ?? mod;
      if (typeof candidate?.subscribe !== "function") {
        throw new Error("@parcel/watcher did not export subscribe()");
      }
      return candidate;
    });
  }
  return defaultParcelPromise;
}

export function resolveWatcherBackendPreference(explicit?: DirWatcherBackendPreference): DirWatcherBackendPreference {
  if (explicit && explicit !== "auto") {
    return explicit;
  }
  const envVal = process.env.PLAYER_ONE_WATCHER_BACKEND?.trim().toLowerCase();
  if (envVal === "chokidar") {
    return "chokidar";
  }
  if (envVal === "parcel" || envVal === "parcel-watcher") {
    return "parcel-watcher";
  }
  return "auto";
}

/** Deterministic snapshot file path for a watched root. */
export function snapshotPathForRoot(snapshotDir: string, rootKey: string): string {
  const hash = crypto.createHash("sha256").update(rootKey).digest("hex").slice(0, 16);
  return nodePath.join(snapshotDir, `${hash}.snap`);
}

/**
 * Parse `@parcel/watcher`'s `DirTree::write` snapshot format (`<count>\n`
 * followed by `<byteLen><utf8Path><mtime> <0|1>\n`). Returns `null` if the
 * buffer does not match the `DirTree` format (e.g. non-BruteForce backend or
 * mock snapshot in unit tests).
 */
export function parseParcelDirTreeBuffer(buf: Buffer): Array<{ path: string; isDir: boolean }> | null {
  let pos = 0;
  const len = buf.length;
  const firstNl = buf.indexOf(0x0a, pos);
  if (firstNl <= 0) {
    return null;
  }
  const countStr = buf.subarray(pos, firstNl).toString("ascii").trim();
  if (!/^\d+$/.test(countStr)) {
    return null;
  }
  const count = Number(countStr);
  pos = firstNl + 1;
  const entries: Array<{ path: string; isDir: boolean }> = [];
  for (let i = 0; i < count; i++) {
    if (pos >= len) {
      return null;
    }
    const numStart = pos;
    while (pos < len && buf[pos] >= 0x30 && buf[pos] <= 0x39) {
      pos += 1;
    }
    if (pos === numStart) {
      return null;
    }
    const byteLen = Number(buf.subarray(numStart, pos).toString("ascii"));
    if (!Number.isFinite(byteLen) || byteLen < 0 || pos + byteLen > len) {
      return null;
    }
    const entryPath = buf.subarray(pos, pos + byteLen).toString("utf8");
    pos += byteLen;
    const lineEnd = buf.indexOf(0x0a, pos);
    if (lineEnd === -1) {
      return null;
    }
    const tail = buf.subarray(pos, lineEnd).toString("ascii").trim();
    pos = lineEnd + 1;
    const isDir = tail.endsWith(" 1") || tail === "1";
    entries.push({ path: entryPath, isDir });
  }
  return entries;
}

/**
 * Async chunked parser for `@parcel/watcher`'s `DirTree::write` snapshot
 * format. Yields to the event loop every `yieldEvery` entries so seeding a
 * 40k-entry root never blocks the main thread for more than a few ms.
 */
async function parseParcelDirTreeBufferChunked(
  buf: Buffer,
  onEntry: (entryPath: string, isDir: boolean) => void,
  opts: { yieldEvery: number; isCancelled: () => boolean },
): Promise<boolean> {
  let pos = 0;
  const len = buf.length;
  const firstNl = buf.indexOf(0x0a, pos);
  if (firstNl <= 0) {
    return false;
  }
  const countStr = buf.subarray(pos, firstNl).toString("ascii").trim();
  if (!/^\d+$/.test(countStr)) {
    return false;
  }
  const count = Number(countStr);
  pos = firstNl + 1;
  for (let i = 0; i < count; i++) {
    if (opts.isCancelled()) {
      return false;
    }
    if (pos >= len) {
      return false;
    }
    const numStart = pos;
    while (pos < len && buf[pos] >= 0x30 && buf[pos] <= 0x39) {
      pos += 1;
    }
    if (pos === numStart) {
      return false;
    }
    const byteLen = Number(buf.subarray(numStart, pos).toString("ascii"));
    if (!Number.isFinite(byteLen) || byteLen < 0 || pos + byteLen > len) {
      return false;
    }
    const entryPath = buf.subarray(pos, pos + byteLen).toString("utf8");
    pos += byteLen;
    const lineEnd = buf.indexOf(0x0a, pos);
    if (lineEnd === -1) {
      return false;
    }
    const tail = buf.subarray(pos, lineEnd).toString("ascii").trim();
    pos = lineEnd + 1;
    const isDir = tail.endsWith(" 1") || tail === "1";
    onEntry(entryPath, isDir);
    if ((i + 1) % opts.yieldEvery === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return true;
}

function createSimpleChokidarBudget(maxEntries: number): {
  budget: ChokidarBudgetLike;
  admit: (p: string) => boolean;
} {
  const seen = new Set<string>();
  let refused = 0;
  return {
    budget: {
      get size() {
        return seen.size;
      },
      get refused() {
        return refused;
      },
      release(p: string) {
        seen.delete(p);
      },
    },
    admit: (p: string): boolean => {
      if (seen.has(p)) {
        return true;
      }
      if (seen.size >= maxEntries) {
        refused += 1;
        return false;
      }
      seen.add(p);
      return true;
    },
  };
}

function defaultChokidarFallback(
  root: string,
  onEvent: (event: DirWatchEvent) => void,
  onReady: () => void,
  onError: (err: unknown) => void,
): { watcher: FSWatcher; budget?: ChokidarBudgetLike } {
  const resolvedRoot = nodePath.resolve(root);
  const { budget, admit } = createSimpleChokidarBudget(DEFAULT_CHOKIDAR_MAX_ENTRIES);
  const watcher = chokidar.watch(root, {
    ignored: (p: string) => {
      const abs = nodePath.resolve(p);
      const rel = relativeWithin(resolvedRoot, abs, { realpath: false });
      if (!rel) {
        return false;
      }
      if (isWorkspaceIgnoredRelativePath(rel)) {
        return true;
      }
      return !admit(abs);
    },
    ignoreInitial: true,
    persistent: true,
    awaitWriteFinish: false,
    followSymlinks: false,
    depth: 24,
  });
  watcher.on("ready", onReady);
  watcher.on("error", onError);
  watcher.on("all", (eventType: string, changedPath: string) => {
    if (eventType === "ready" || eventType === "raw" || eventType === "error") {
      return;
    }
    const type: DirWatchEventKind =
      eventType === "unlink" || eventType === "unlinkDir"
        ? "delete"
        : eventType === "add" || eventType === "addDir"
          ? "create"
          : "update";
    if (type === "delete") {
      budget.release(nodePath.resolve(changedPath));
    }
    const isDirectory = eventType === "addDir" || eventType === "unlinkDir";
    onEvent({ type, path: changedPath, isDirectory });
  });
  return { watcher, budget };
}

function isEnospcError(err: unknown): boolean {
  if (typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "ENOSPC") {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\bENOSPC\b|no space left on device|System limit for number of file watchers/i.test(msg);
}

async function sweepStaleSnapshotTemps(snapshotFile: string): Promise<void> {
  const dir = nodePath.dirname(snapshotFile);
  const prefix = `${nodePath.basename(snapshotFile)}.`;
  try {
    const entries = await fs.promises.readdir(dir);
    for (const name of entries) {
      if (name.startsWith(prefix) && name.endsWith(".tmp")) {
        await fs.promises.unlink(nodePath.join(dir, name)).catch(() => {});
      }
    }
  } catch {
    // Snapshot directory may not exist yet on first boot.
  }
}

/**
 * Start watching `options.root` with `@parcel/watcher` (default) or bounded
 * `chokidar` fallback.
 */
export function watchDirectory(options: WatchDirectoryOptions): DirWatcherHandle {
  const resolvedRoot = nodePath.resolve(options.root);
  // Subscribe on the real physical directory when `root` itself is a symlink
  // (Linux inotify passes IN_ONLYDIR | IN_DONT_FOLLOW), then map emitted paths
  // back to the caller's spelling so `#848` root indices match unchanged.
  let subscribeRoot = options.canonicalRoot ? nodePath.resolve(options.canonicalRoot) : resolvedRoot;
  try {
    subscribeRoot = fs.realpathSync(resolvedRoot);
  } catch {
    // Keep canonicalRoot / resolvedRoot when realpath is unavailable.
  }
  const rootKey = subscribeRoot;
  const isIgnoredRel = options.isIgnoredRelative ?? isWorkspaceIgnoredRelativePath;
  const sliceSize = Math.max(1, options.batchSliceSize ?? DEFAULT_BATCH_SLICE_SIZE);
  const pref = resolveWatcherBackendPreference(options.backend);
  const fallbackFactory = options.createChokidarFallback ?? defaultChokidarFallback;
  const snapshotOpts = options.snapshot;
  const snapshotFile = snapshotOpts ? snapshotPathForRoot(snapshotOpts.dir, rootKey) : null;
  const maxReplayEvents = Math.max(1, snapshotOpts?.maxReplayEvents ?? DEFAULT_MAX_REPLAY_EVENTS);
  const snapshotMaxAgeMs = snapshotOpts?.maxAgeMs;
  const snapshotRefreshMs = snapshotOpts?.refreshIntervalMs ?? DEFAULT_SNAPSHOT_REFRESH_MS;
  const commitSettleMs = Math.max(0, snapshotOpts?.commitSettleMs ?? DEFAULT_COMMIT_SETTLE_MS);
  const retryBackoffBaseMs = Math.max(50, snapshotOpts?.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS);
  const expandLinuxFolders = process.platform === "linux";

  let backend: DirWatcherBackend = pref === "chokidar" ? "chokidar-fallback" : "parcel-watcher";
  let degraded = false;
  let fallbackReason: string | undefined;
  let overflowCount = 0;
  let catchup: DirWatcherCatchupInfo | undefined;
  let closed = false;
  let dirtySinceSnapshot = false;
  let commitFrozen = false;
  let activityEpoch = 0;
  let pendingDirExpansions = 0;
  let snapshotWriteInFlight: Promise<boolean> | null = null;
  let snapshotTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;
  let parcelModule: ParcelWatcherModule | null = null;
  let activeIgnorePatterns: Array<string | RegExp> | undefined;
  let subscription: ParcelWatcherSubscription | null = null;
  let fallbackWatcher: FSWatcher | null = null;
  let fallbackBudget: ChokidarBudgetLike | undefined;

  // Linux folder-semantics state:
  // - `knownDirs` + `dirChildren` mirror the watched tree (seeded from parcel's
  //   already-in-memory `DirTree` at startup, zero extra disk walk) so deleting
  //   or moving out a folder emits per-file deletes for every descendant.
  // - `subSubscriptions` holds sub-watchers for newly moved-in / burst-created
  //   subdirectories that Linux `InotifyBackend` did not recursively watch.
  const knownDirs = new Set<string>();
  const dirChildren = new Map<string, Set<string>>();
  const subSubscriptions = new Map<string, ParcelWatcherSubscription>();
  const subscribingDirs = new Set<string>();
  /** Directories with subfolders that were renamed/moved away (guards against stale Linux inotify watches). */
  const movedDirPrefixes = new Set<string>();
  /** Paths whose delete was already emitted by `untrackTreeInto` in the current burst (dedup only). */
  const burstEmittedDeletes = new Set<string>();
  /** Tracked parent directories of deleted entries in the current burst (for missing-rmdir recovery). */
  const burstDeletedParents = new Set<string>();
  /** True when the active burst included at least one native `create` event (distinguishes move from `rm -rf`). */
  let burstSawCreate = false;
  /** Count of raw native events received since the last post-burst reconciliation. */
  let burstRawCount = 0;
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  let reconcileInFlight = false;
  /** Specific Fold binding keys (`ws:<id>` / `ms:<slug>`) awaiting scoped reindex on delivery failure. */
  const pendingFailedBindings = new Set<string>();

  // Live events arriving while startup `getEventsSince` runs are buffered so
  // nothing between the old snapshot and live attach is lost.
  let bufferingLive = false;
  const bufferedLive: ParcelWatcherEvent[] = [];

  // Two-stage chunked dispatcher: raw native events are sliced BEFORE running
  // path filtering, untrackTree, and lstatSync so a 40k-file burst never blocks
  // the event loop for > 200 ms.
  const rawQueue: ParcelWatcherEvent[] = [];
  let rawQueueHead = 0;
  const queue: DirWatchEvent[] = [];
  let queueHead = 0;
  let draining = false;

  function toCallerPath(nativePath: string): string {
    const abs = nodePath.resolve(nativePath);
    if (subscribeRoot === resolvedRoot) {
      return abs;
    }
    const rel = relativeWithin(subscribeRoot, abs, { realpath: false });
    if (rel === null) {
      return abs;
    }
    return rel === "" ? resolvedRoot : nodePath.join(resolvedRoot, rel);
  }

  function toSubscribePath(callerPath: string): string {
    const abs = nodePath.resolve(callerPath);
    if (subscribeRoot === resolvedRoot) {
      return abs;
    }
    const rel = relativeWithin(resolvedRoot, abs, { realpath: false });
    if (rel === null) {
      return abs;
    }
    return rel === "" ? subscribeRoot : nodePath.join(subscribeRoot, rel);
  }

  function trackEntry(callerPath: string, isDir: boolean): void {
    if (callerPath === resolvedRoot) {
      return;
    }
    const parent = nodePath.dirname(callerPath);
    let children = dirChildren.get(parent);
    if (!children) {
      children = new Set();
      dirChildren.set(parent, children);
    }
    children.add(callerPath);
    if (isDir) {
      knownDirs.add(callerPath);
    }
  }

  function recordMovedDirPrefix(callerPath: string): void {
    movedDirPrefixes.delete(callerPath);
    movedDirPrefixes.add(callerPath);
    if (movedDirPrefixes.size > MAX_MOVED_DIR_PREFIXES) {
      const oldest = movedDirPrefixes.values().next().value;
      if (oldest !== undefined) {
        movedDirPrefixes.delete(oldest);
      }
    }
  }

  function untrackTreeInto(
    callerPath: string,
    out: DirWatchEvent[],
    opts?: { recordMove?: boolean; recordEmitted?: boolean },
  ): void {
    const parent = nodePath.dirname(callerPath);
    const siblings = dirChildren.get(parent);
    if (siblings) {
      siblings.delete(callerPath);
      if (siblings.size === 0) {
        dirChildren.delete(parent);
      }
    }
    if (!knownDirs.has(callerPath)) {
      out.push({ type: "delete", path: callerPath, isDirectory: false });
      return;
    }

    const dirDeletes: DirWatchEvent[] = [];
    const stack: string[] = [callerPath];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      knownDirs.delete(dir);
      const kids = dirChildren.get(dir);
      dirChildren.delete(dir);
      if (kids) {
        for (const child of kids) {
          if (knownDirs.has(child)) {
            stack.push(child);
          } else {
            if (opts?.recordEmitted) {
              burstEmittedDeletes.add(child);
            }
            out.push({ type: "delete", path: child, isDirectory: false });
          }
        }
      }
      if (opts?.recordEmitted && dir !== callerPath) {
        burstEmittedDeletes.add(dir);
      }
      dirDeletes.push({ type: "delete", path: dir, isDirectory: true });
    }
    if (opts?.recordMove && dirDeletes.length > 1) {
      recordMovedDirPrefix(callerPath);
    }
    // Emit directory deletes bottom-up (children before parent).
    for (let i = dirDeletes.length - 1; i >= 0; i--) {
      out.push(dirDeletes[i]);
    }
  }

  function isUnderMovedDirPrefix(callerPath: string): boolean {
    if (movedDirPrefixes.size === 0) {
      return false;
    }
    for (const pref of movedDirPrefixes) {
      if (callerPath === pref || isWithin(pref, callerPath, { realpath: false })) {
        return true;
      }
    }
    return false;
  }

  function teardownSubSubscriptionsUnder(callerPrefix: string): void {
    for (const [subPath, sub] of Array.from(subSubscriptions.entries())) {
      if (subPath === callerPrefix || isWithin(callerPrefix, subPath, { realpath: false })) {
        subSubscriptions.delete(subPath);
        void sub.unsubscribe().catch(() => {});
      }
    }
  }

  async function seedKnownTreeFromParcel(parcel: ParcelWatcherModule): Promise<void> {
    if (!expandLinuxFolders || typeof parcel.writeSnapshot !== "function" || closed) {
      return;
    }
    const seedDir = snapshotOpts?.dir ?? os.tmpdir();
    const seedPath = nodePath.join(
      seedDir,
      `.watcher-seed-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`,
    );
    try {
      await fs.promises.mkdir(seedDir, { recursive: true });
      await parcel.writeSnapshot(subscribeRoot, seedPath, { ignore: activeIgnorePatterns });
      if (closed) {
        return;
      }
      const buf = await fs.promises.readFile(seedPath);
      await parseParcelDirTreeBufferChunked(
        buf,
        (entryPath, isDir) => {
          const callerPath = toCallerPath(entryPath);
          const rel = relativeWithin(resolvedRoot, callerPath, { realpath: false });
          if (!rel || isIgnoredRel(rel)) {
            return;
          }
          trackEntry(callerPath, isDir);
        },
        { yieldEvery: SEED_PARSE_YIELD_EVERY, isCancelled: () => closed },
      );
    } catch {
      // Non-fatal: tree seeding only optimizes folder-delete expansion.
    } finally {
      await fs.promises.unlink(seedPath).catch(() => {});
    }
  }

  async function ensureSubSubscription(callerDir: string, subscribeDir: string): Promise<void> {
    if (closed || !parcelModule || subSubscriptions.has(callerDir) || subscribingDirs.has(callerDir)) {
      return;
    }
    subscribingDirs.add(callerDir);
    try {
      const sub = await parcelModule.subscribe(
        subscribeDir,
        (err, events) => {
          if (closed) {
            return;
          }
          if (err) {
            const message = err.message ?? String(err);
            const overflow = OVERFLOW_RE.test(message);
            const enospc = isEnospcError(err);
            if (overflow) {
              overflowCount += 1;
            }
            if (enospc) {
              degraded = true;
            }
            options.onError?.(err, { overflow, enospc });
            return;
          }
          if (Array.isArray(events) && events.length > 0) {
            if (bufferingLive) {
              for (const ev of events) {
                bufferedLive.push(ev);
              }
            } else {
              enqueueNativeEvents(events);
            }
          }
        },
        { ignore: activeIgnorePatterns },
      );
      if (closed) {
        void sub.unsubscribe().catch(() => {});
        return;
      }
      subSubscriptions.set(callerDir, sub);
    } catch {
      // Directory may have vanished mid-burst or hit ENOSPC; handled via live events / catch-up.
    } finally {
      subscribingDirs.delete(callerDir);
    }
  }

  async function expandCreatedDirectory(callerDir: string, subscribeDir: string): Promise<void> {
    pendingDirExpansions += 1;
    try {
      const relRoot = relativeWithin(resolvedRoot, callerDir, { realpath: false });
      const baseDepth = relRoot ? relRoot.split(/[\\/]/).length : 0;
      if (baseDepth > MAX_DIR_EXPAND_DEPTH) {
        return;
      }
      let topEntries: fs.Dirent[];
      try {
        topEntries = await fs.promises.readdir(subscribeDir, { withFileTypes: true });
      } catch {
        return;
      }
      if (closed || topEntries.length === 0) {
        return;
      }

      // Attach sub-subscriptions to immediate non-ignored real subdirectories
      // BEFORE walking them so any file written during or after the walk is
      // guaranteed to be seen (zero race window).
      const immediateSubdirs: Array<{ callerPath: string; subscribePath: string }> = [];
      for (const entry of topEntries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
          continue;
        }
        const childCaller = nodePath.join(callerDir, entry.name);
        const childRel = relativeWithin(resolvedRoot, childCaller, { realpath: false });
        if (childRel && isIgnoredRel(childRel)) {
          continue;
        }
        immediateSubdirs.push({
          callerPath: childCaller,
          subscribePath: nodePath.join(subscribeDir, entry.name),
        });
      }
      if (immediateSubdirs.length > 0) {
        await Promise.all(immediateSubdirs.map((d) => ensureSubSubscription(d.callerPath, d.subscribePath)));
      }
      if (closed) {
        return;
      }

      // Async sliced BFS walk of the newly created directory tree.
      const stack: Array<{ callerPath: string; subscribePath: string; depth: number }> = [
        { callerPath: callerDir, subscribePath: subscribeDir, depth: baseDepth },
      ];
      const discovered: DirWatchEvent[] = [];
      let visited = 0;

      while (stack.length > 0 && !closed) {
        const current = stack.pop()!;
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(current.subscribePath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          const childCaller = nodePath.join(current.callerPath, entry.name);
          const childRel = relativeWithin(resolvedRoot, childCaller, { realpath: false });
          if (childRel && isIgnoredRel(childRel)) {
            continue;
          }
          const isRealDir = entry.isDirectory() && !entry.isSymbolicLink();
          trackEntry(childCaller, isRealDir);
          discovered.push({ type: "create", path: childCaller, isDirectory: isRealDir });
          if (isRealDir && current.depth + 1 <= MAX_DIR_EXPAND_DEPTH) {
            stack.push({
              callerPath: childCaller,
              subscribePath: nodePath.join(current.subscribePath, entry.name),
              depth: current.depth + 1,
            });
          }
          visited += 1;
          if (visited % DIR_EXPAND_YIELD_EVERY === 0) {
            if (discovered.length > 0) {
              activityEpoch += 1;
              dirtySinceSnapshot = true;
              enqueueFilteredEvents(discovered.splice(0));
            }
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (closed) {
              return;
            }
          }
        }
      }

      if (!closed && discovered.length > 0) {
        activityEpoch += 1;
        dirtySinceSnapshot = true;
        enqueueFilteredEvents(discovered);
      }
    } finally {
      pendingDirExpansions = Math.max(0, pendingDirExpansions - 1);
    }
  }

  function processRawSlice(rawSlice: readonly ParcelWatcherEvent[]): void {
    const filtered = filterNativeEvents(rawSlice);
    if (!expandLinuxFolders) {
      for (const ev of filtered) {
        queue.push(ev);
      }
      return;
    }

    const dirsToExpand: Array<{ callerPath: string; subscribePath: string }> = [];

    for (const ev of filtered) {
      if (ev.type === "delete") {
        // Deduplicate native deletes for descendants already expanded by
        // `untrackTreeInto` during this burst — never drops an un-emitted path.
        if (burstEmittedDeletes.delete(ev.path)) {
          continue;
        }
        // Guard against ghost deletes fired by stale Linux inotify watches on
        // moved subfolders (only populated when a real move occurred, never on
        // plain `rm -rf`).
        if (isUnderMovedDirPrefix(ev.path)) {
          const subPath = toSubscribePath(ev.path);
          let stillExists = false;
          try {
            fs.lstatSync(subPath);
            stillExists = true;
          } catch {
            stillExists = false;
          }
          if (stillExists) {
            continue;
          }
          const isTracked =
            knownDirs.has(ev.path) || (dirChildren.get(nodePath.dirname(ev.path))?.has(ev.path) ?? false);
          if (!isTracked) {
            continue;
          }
        }
        // Record tracked ancestor directories so post-burst reconciliation can
        // recover any parent `rmdir` silently dropped by Linux `IN_Q_OVERFLOW`.
        let ancestor = nodePath.dirname(ev.path);
        while (ancestor !== resolvedRoot && ancestor !== nodePath.dirname(ancestor)) {
          if (knownDirs.has(ancestor)) {
            burstDeletedParents.add(ancestor);
          }
          ancestor = nodePath.dirname(ancestor);
        }
        teardownSubSubscriptionsUnder(ev.path);
        untrackTreeInto(ev.path, queue, { recordMove: burstSawCreate, recordEmitted: true });
        continue;
      }

      if (ev.type === "create") {
        const subPath = toSubscribePath(ev.path);
        let st: fs.Stats;
        try {
          st = fs.lstatSync(subPath);
        } catch {
          // Path does not exist on disk (e.g. ghost create from a moved folder's
          // stale inotify watch, or already unlinked before delivery).
          continue;
        }
        // If an old moved prefix is re-created on disk, clear it from the moved set.
        movedDirPrefixes.delete(ev.path);
        const isRealDir = st.isDirectory() && !st.isSymbolicLink();
        trackEntry(ev.path, isRealDir);
        queue.push({ type: "create", path: ev.path, isDirectory: isRealDir });
        if (isRealDir) {
          dirsToExpand.push({ callerPath: ev.path, subscribePath: subPath });
        }
        continue;
      }

      // update: drop ghost updates under moved prefixes when the old path does not exist.
      if (isUnderMovedDirPrefix(ev.path)) {
        try {
          fs.lstatSync(toSubscribePath(ev.path));
        } catch {
          continue;
        }
      }
      const isDir = knownDirs.has(ev.path);
      trackEntry(ev.path, isDir);
      queue.push({ type: "update", path: ev.path, isDirectory: isDir });
    }

    for (const dir of dirsToExpand) {
      void expandCreatedDirectory(dir.callerPath, dir.subscribePath);
    }
  }

  function drainSlice(): void {
    draining = false;
    if (closed) {
      rawQueue.length = 0;
      rawQueueHead = 0;
      queue.length = 0;
      queueHead = 0;
      return;
    }

    // If the filtered dispatch queue is empty, process at most `sliceSize` raw
    // native events per turn so filter/untrack/lstat never monopolize the loop.
    if (queueHead >= queue.length && rawQueueHead < rawQueue.length) {
      const rawEnd = Math.min(rawQueue.length, rawQueueHead + sliceSize);
      const rawSlice = rawQueue.slice(rawQueueHead, rawEnd);
      rawQueueHead = rawEnd;
      if (rawQueueHead >= rawQueue.length) {
        rawQueue.length = 0;
        rawQueueHead = 0;
      }
      processRawSlice(rawSlice);
    }

    if (queueHead < queue.length) {
      const end = Math.min(queue.length, queueHead + sliceSize);
      const slice = queue.slice(queueHead, end);
      queueHead = end;
      if (queueHead >= queue.length) {
        queue.length = 0;
        queueHead = 0;
      }
      options.onBatch(slice);
    }

    if (!closed && (queueHead < queue.length || rawQueueHead < rawQueue.length)) {
      draining = true;
      setImmediate(drainSlice);
    } else if (!closed && expandLinuxFolders) {
      if (burstDeletedParents.size > 0 || burstRawCount >= LARGE_BURST_RECONCILE_THRESHOLD) {
        schedulePostBurstReconcile();
      } else {
        burstEmittedDeletes.clear();
        burstSawCreate = false;
      }
    }
  }

  function schedulePostBurstReconcile(): void {
    if (closed || !expandLinuxFolders) {
      return;
    }
    if (reconcileTimer) {
      clearTimeout(reconcileTimer);
    }
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null;
      void runPostBurstReconcile();
    }, RECONCILE_SETTLE_MS);
    reconcileTimer.unref?.();
  }

  /**
   * Post-burst Linux reconciliation:
   * 1. Checks tracked parent directories of deleted entries (shallowest-first)
   *    via async `lstat` — recovers any parent `rmdir` silently dropped when a
   *    large `rm -rf` overflows `fs.inotify.max_queued_events` (parcel's C++
   *    `InotifyBackend` does not surface `IN_Q_OVERFLOW` as an error callback).
   * 2. After large bursts (`>= LARGE_BURST_RECONCILE_THRESHOLD` raw events),
   *    reconciles the in-memory tree mirror against a fresh C++ `writeSnapshot`
   *    (parsed in 500-entry async chunks) to recover any file deletes or creates
   *    dropped even when the parent folder remained on disk.
   */
  async function runPostBurstReconcile(): Promise<void> {
    if (closed || reconcileInFlight || !expandLinuxFolders) {
      return;
    }
    if (queueHead < queue.length || rawQueueHead < rawQueue.length || draining || pendingDirExpansions > 0) {
      schedulePostBurstReconcile();
      return;
    }
    reconcileInFlight = true;
    const parents = Array.from(burstDeletedParents);
    const rawCount = burstRawCount;
    burstDeletedParents.clear();
    burstRawCount = 0;
    burstEmittedDeletes.clear();
    burstSawCreate = false;

    try {
      // Step A: shallowest-first check of parent directories that saw child deletes.
      if (parents.length > 0) {
        parents.sort((a, b) => a.length - b.length);
        const recovered: DirWatchEvent[] = [];
        let checked = 0;
        for (const dir of parents) {
          if (closed) {
            return;
          }
          if (!knownDirs.has(dir)) {
            continue;
          }
          let gone = false;
          try {
            await fs.promises.lstat(toSubscribePath(dir));
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === "ENOENT" || code === "ENOTDIR") {
              gone = true;
            }
          }
          if (closed) {
            return;
          }
          if (gone && knownDirs.has(dir)) {
            teardownSubSubscriptionsUnder(dir);
            untrackTreeInto(dir, recovered);
          } else if (!gone && knownDirs.has(dir)) {
            const trackedKids = dirChildren.get(dir);
            if (trackedKids && trackedKids.size > 0) {
              try {
                const liveNames = new Set(await fs.promises.readdir(toSubscribePath(dir)));
                if (closed) {
                  return;
                }
                for (const child of Array.from(trackedKids)) {
                  if (!liveNames.has(nodePath.basename(child))) {
                    teardownSubSubscriptionsUnder(child);
                    untrackTreeInto(child, recovered);
                  }
                }
              } catch (err) {
                const code = (err as NodeJS.ErrnoException)?.code;
                if ((code === "ENOENT" || code === "ENOTDIR") && knownDirs.has(dir)) {
                  teardownSubSubscriptionsUnder(dir);
                  untrackTreeInto(dir, recovered);
                }
              }
            }
          }
          checked += 1;
          if (checked % 100 === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
        if (!closed && recovered.length > 0) {
          activityEpoch += 1;
          dirtySinceSnapshot = true;
          enqueueFilteredEvents(recovered);
        }
      }

      // Step B: full non-blocking mirror reconciliation after large bursts.
      if (
        !closed &&
        rawCount >= LARGE_BURST_RECONCILE_THRESHOLD &&
        parcelModule &&
        typeof parcelModule.writeSnapshot === "function"
      ) {
        const startEpoch = activityEpoch;
        const seedDir = snapshotOpts?.dir ?? os.tmpdir();
        const tmpSnap = nodePath.join(
          seedDir,
          `.watcher-reconcile-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`,
        );
        try {
          await fs.promises.mkdir(seedDir, { recursive: true });
          // Use `brute-force` so C++ walks the live filesystem rather than
          // dumping InotifyBackend's own cached DirTree (which can also miss
          // entries when the kernel inotify queue overflows).
          await parcelModule.writeSnapshot(subscribeRoot, tmpSnap, {
            ignore: activeIgnorePatterns,
            backend: "brute-force",
          });
          if (closed) {
            return;
          }
          const buf = await fs.promises.readFile(tmpSnap);
          const liveDirs = new Set<string>();
          const liveFiles = new Set<string>();
          const parsed = await parseParcelDirTreeBufferChunked(
            buf,
            (entryPath, isDir) => {
              const callerPath = toCallerPath(entryPath);
              const rel = relativeWithin(resolvedRoot, callerPath, { realpath: false });
              if (!rel || isIgnoredRel(rel)) {
                return;
              }
              if (isDir) {
                liveDirs.add(callerPath);
              } else {
                liveFiles.add(callerPath);
              }
            },
            { yieldEvery: SEED_PARSE_YIELD_EVERY, isCancelled: () => closed || activityEpoch !== startEpoch },
          );
          if (closed) {
            return;
          }
          if (!parsed) {
            if (activityEpoch !== startEpoch) {
              burstRawCount = Math.max(burstRawCount, rawCount);
              schedulePostBurstReconcile();
            }
            return;
          }
          if (activityEpoch !== startEpoch || rawQueueHead < rawQueue.length) {
            burstRawCount = Math.max(burstRawCount, rawCount);
            schedulePostBurstReconcile();
            return;
          }

          const missing: DirWatchEvent[] = [];
          let ops = 0;

          // Missing directory deletes (shallowest-first so ancestor untrack covers subtree).
          const missingDirs: string[] = [];
          for (const dir of knownDirs) {
            if (!liveDirs.has(dir)) {
              missingDirs.push(dir);
            }
          }
          missingDirs.sort((a, b) => a.length - b.length);
          for (const dir of missingDirs) {
            if (closed || activityEpoch !== startEpoch) {
              return;
            }
            if (!knownDirs.has(dir)) {
              continue;
            }
            teardownSubSubscriptionsUnder(dir);
            untrackTreeInto(dir, missing);
            ops += 1;
            if (ops % SEED_PARSE_YIELD_EVERY === 0) {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          }

          // Missing file deletes in surviving directories.
          for (const [parentDir, kids] of Array.from(dirChildren.entries())) {
            if (closed || activityEpoch !== startEpoch) {
              return;
            }
            for (const child of Array.from(kids)) {
              if (!knownDirs.has(child) && !liveFiles.has(child)) {
                kids.delete(child);
                missing.push({ type: "delete", path: child, isDirectory: false });
              }
              ops += 1;
              if (ops % SEED_PARSE_YIELD_EVERY === 0) {
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
            }
            if (kids.size === 0) {
              dirChildren.delete(parentDir);
            }
          }

          // Missing creates (directories first, then files).
          for (const dir of liveDirs) {
            if (closed || activityEpoch !== startEpoch) {
              return;
            }
            if (!knownDirs.has(dir)) {
              trackEntry(dir, true);
              missing.push({ type: "create", path: dir, isDirectory: true });
            }
            ops += 1;
            if (ops % SEED_PARSE_YIELD_EVERY === 0) {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          }
          for (const file of liveFiles) {
            if (closed || activityEpoch !== startEpoch) {
              return;
            }
            const parent = nodePath.dirname(file);
            if (!dirChildren.get(parent)?.has(file)) {
              trackEntry(file, false);
              missing.push({ type: "create", path: file, isDirectory: false });
            }
            ops += 1;
            if (ops % SEED_PARSE_YIELD_EVERY === 0) {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          }

          if (!closed && missing.length > 0) {
            options.logger?.info?.(
              `[native-dir-watcher] post-burst reconcile root=${resolvedRoot} recovered ${missing.length} event(s) after ${rawCount} raw events`,
            );
            activityEpoch += 1;
            dirtySinceSnapshot = true;
            enqueueFilteredEvents(missing);
          }
        } catch {
          // Non-fatal: best-effort recovery; startup catch-up covers anything missed.
        } finally {
          await fs.promises.unlink(tmpSnap).catch(() => {});
        }
      }
    } finally {
      reconcileInFlight = false;
      if (!closed && (burstDeletedParents.size > 0 || burstRawCount >= LARGE_BURST_RECONCILE_THRESHOLD)) {
        schedulePostBurstReconcile();
      } else if (!closed && dirtySinceSnapshot && !commitFrozen && isReadyToCommitSnapshot()) {
        void commitSnapshotIfQuiescent();
      }
    }
  }

  function filterNativeEvents(rawEvents: readonly ParcelWatcherEvent[]): DirWatchEvent[] {
    const out: DirWatchEvent[] = [];
    for (const ev of rawEvents) {
      const callerPath = toCallerPath(ev.path);
      const rel = relativeWithin(resolvedRoot, callerPath, { realpath: false });
      if (rel && isIgnoredRel(rel)) {
        continue;
      }
      out.push({ type: ev.type, path: callerPath });
    }
    return out;
  }

  async function filterNativeEventsAsync(rawEvents: readonly ParcelWatcherEvent[]): Promise<DirWatchEvent[]> {
    const out: DirWatchEvent[] = [];
    for (let i = 0; i < rawEvents.length; i++) {
      if (closed) {
        return out;
      }
      const ev = rawEvents[i];
      const callerPath = toCallerPath(ev.path);
      const rel = relativeWithin(resolvedRoot, callerPath, { realpath: false });
      if (!rel || !isIgnoredRel(rel)) {
        out.push({ type: ev.type, path: callerPath });
      }
      if ((i + 1) % DIFF_FILTER_YIELD_EVERY === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    return out;
  }

  function enqueueFilteredEvents(filtered: readonly DirWatchEvent[]): void {
    if (closed || filtered.length === 0) {
      return;
    }
    for (const ev of filtered) {
      queue.push(ev);
    }
    if ((queueHead < queue.length || rawQueueHead < rawQueue.length) && !draining) {
      drainSlice();
    }
  }

  function enqueueNativeEvents(rawEvents: readonly ParcelWatcherEvent[]): void {
    if (closed || rawEvents.length === 0) {
      return;
    }
    activityEpoch += 1;
    dirtySinceSnapshot = true;
    burstRawCount += rawEvents.length;
    for (const ev of rawEvents) {
      if (ev.type === "create") {
        burstSawCreate = true;
      }
      rawQueue.push(ev);
    }
    if (!draining) {
      drainSlice();
    }
  }

  function isReadyToCommitSnapshot(): boolean {
    if (closed || commitFrozen || !snapshotFile || !parcelModule || typeof parcelModule.writeSnapshot !== "function") {
      return false;
    }
    if (
      bufferingLive ||
      rawQueueHead < rawQueue.length ||
      queueHead < queue.length ||
      draining ||
      pendingDirExpansions > 0 ||
      reconcileInFlight ||
      reconcileTimer !== null
    ) {
      return false;
    }
    if (snapshotOpts?.isQuiescent && !snapshotOpts.isQuiescent()) {
      return false;
    }
    return true;
  }

  async function commitSnapshotIfQuiescent(): Promise<boolean> {
    if (!isReadyToCommitSnapshot() || !snapshotFile || !parcelModule?.writeSnapshot) {
      return false;
    }
    if (snapshotWriteInFlight) {
      return snapshotWriteInFlight;
    }
    const writeFn = parcelModule.writeSnapshot.bind(parcelModule);
    const task = (async () => {
      const epochBefore = activityEpoch;
      const failureSeqBefore = snapshotOpts?.getFailureSeq?.() ?? 0;
      const tmpPath = `${snapshotFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      try {
        await fs.promises.mkdir(nodePath.dirname(snapshotFile), { recursive: true });
        await writeFn(subscribeRoot, tmpPath, { ignore: activeIgnorePatterns });

        // Wait past @parcel/watcher's 500 ms C++ debounce so any event already
        // folded into parcel's DirTree has reached JS before we rename.
        if (commitSettleMs > 0) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, commitSettleMs);
            t.unref?.();
          });
        }

        const failureSeqAfter = snapshotOpts?.getFailureSeq?.() ?? 0;
        if (!isReadyToCommitSnapshot() || activityEpoch !== epochBefore || failureSeqAfter !== failureSeqBefore) {
          await fs.promises.unlink(tmpPath).catch(() => {});
          return false;
        }

        await fs.promises.rename(tmpPath, snapshotFile);
        dirtySinceSnapshot = false;
        return true;
      } catch (err) {
        await fs.promises.unlink(tmpPath).catch(() => {});
        options.logger?.warn?.(
          `[native-dir-watcher] snapshot write failed for root=${resolvedRoot}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      } finally {
        snapshotWriteInFlight = null;
      }
    })();
    snapshotWriteInFlight = task;
    return task;
  }

  function scheduleReindexRetry(eventCount: number, reason: DirWatcherCatchupReason): void {
    if (closed || retryTimer || !snapshotOpts?.onReplayCapExceeded) {
      return;
    }
    const delayMs = Math.min(MAX_RETRY_BACKOFF_MS, retryBackoffBaseMs * 2 ** retryAttempt);
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (closed || !commitFrozen) {
        return;
      }
      void attemptCatchupReindex(eventCount, reason);
    }, delayMs);
    retryTimer.unref?.();
  }

  async function attemptCatchupReindex(eventCount: number, reason: DirWatcherCatchupReason): Promise<boolean> {
    if (closed) {
      return false;
    }
    const bindingsToRetry =
      reason === "delivery-failed" && pendingFailedBindings.size > 0 ? Array.from(pendingFailedBindings) : undefined;
    let queued = false;
    try {
      queued =
        (await snapshotOpts?.onReplayCapExceeded?.({
          root: resolvedRoot,
          eventCount,
          cap: maxReplayEvents,
          reason,
          ...(bindingsToRetry ? { failedBindings: bindingsToRetry } : {}),
        })) === true;
    } catch (err) {
      options.logger?.warn?.(
        `[native-dir-watcher] incremental Fold reindex queueing failed for root=${resolvedRoot} (${reason}): ${err instanceof Error ? err.message : String(err)}`,
      );
      queued = false;
    }

    if (queued) {
      if (bindingsToRetry) {
        for (const key of bindingsToRetry) {
          pendingFailedBindings.delete(key);
        }
      } else {
        pendingFailedBindings.clear();
      }
      if (pendingFailedBindings.size === 0) {
        commitFrozen = false;
        retryAttempt = 0;
        if (!fallbackReason) {
          degraded = false;
        }
        catchup = { status: "reindex-queued", eventCount, cap: maxReplayEvents, at: Date.now() };
        dirtySinceSnapshot = true;
        void commitSnapshotIfQuiescent();
      } else {
        scheduleReindexRetry(0, "delivery-failed");
      }
      return true;
    }

    commitFrozen = true;
    degraded = true;
    catchup = {
      status: reason === "diff-failed" ? "diff-failed" : "reindex-failed",
      eventCount,
      cap: maxReplayEvents,
      at: Date.now(),
    };
    scheduleReindexRetry(eventCount, reason);
    return false;
  }

  async function runStartupCatchup(parcel: ParcelWatcherModule): Promise<void> {
    if (!snapshotFile || !snapshotOpts || closed) {
      return;
    }
    await sweepStaleSnapshotTemps(snapshotFile);

    let snapshotStat: fs.Stats | null = null;
    try {
      const st = await fs.promises.stat(snapshotFile);
      if (st.isFile() && st.size > 0) {
        snapshotStat = st;
      }
    } catch {
      snapshotStat = null;
    }

    if (!snapshotStat || typeof parcel.getEventsSince !== "function") {
      catchup = { status: "baseline", eventCount: 0, at: Date.now() };
      dirtySinceSnapshot = true;
      return;
    }

    if (snapshotMaxAgeMs !== undefined && Date.now() - snapshotStat.mtimeMs > snapshotMaxAgeMs) {
      options.logger?.warn?.(
        `[native-dir-watcher] snapshot for root=${resolvedRoot} exceeds maxAgeMs=${snapshotMaxAgeMs}; queueing bounded incremental Fold reindex`,
      );
      await attemptCatchupReindex(0, "stale-snapshot");
      return;
    }

    let rawMissed: ParcelWatcherEvent[];
    try {
      rawMissed = await parcel.getEventsSince(subscribeRoot, snapshotFile, { ignore: activeIgnorePatterns });
    } catch (err) {
      options.logger?.warn?.(
        `[native-dir-watcher] snapshot diff failed for root=${resolvedRoot} (${err instanceof Error ? err.message : String(err)}); queueing bounded incremental Fold reindex`,
      );
      await attemptCatchupReindex(0, "diff-failed");
      return;
    }

    if (closed) {
      return;
    }

    const filtered = await filterNativeEventsAsync(rawMissed);
    if (closed) {
      return;
    }
    if (filtered.length <= maxReplayEvents) {
      catchup = { status: "replayed", eventCount: filtered.length, cap: maxReplayEvents, at: Date.now() };
      if (filtered.length > 0) {
        options.logger?.info?.(
          `[native-dir-watcher] startup catch-up root=${resolvedRoot} replaying ${filtered.length} offline event(s)`,
        );
        activityEpoch += 1;
        dirtySinceSnapshot = true;
        enqueueFilteredEvents(filtered);
      }
      return;
    }

    options.logger?.warn?.(
      `[native-dir-watcher] startup catch-up root=${resolvedRoot} saw ${filtered.length} offline events (> cap ${maxReplayEvents}); queueing bounded incremental Fold reindex`,
    );
    await attemptCatchupReindex(filtered.length, "cap-exceeded");
  }

  let resolveReady!: () => void;
  let readySettled = false;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const markReady = () => {
    if (!readySettled) {
      readySettled = true;
      resolveReady();
    }
  };

  function startChokidar(reason?: string): void {
    if (closed) {
      markReady();
      return;
    }
    backend = "chokidar-fallback";
    if (reason) {
      degraded = true;
      fallbackReason = reason;
      if (!loggedLoadFailureReasons.has(reason)) {
        loggedLoadFailureReasons.add(reason);
        options.logger?.warn?.(
          `[native-dir-watcher] @parcel/watcher unavailable (${reason}); falling back to bounded chokidar`,
        );
      }
    }
    const started = fallbackFactory(
      resolvedRoot,
      (ev) => {
        if (!closed) {
          options.onBatch([ev]);
        }
      },
      markReady,
      (err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        const enospc = isEnospcError(error);
        if (enospc) {
          degraded = true;
        }
        options.onError?.(error, { overflow: false, enospc });
      },
    );
    fallbackWatcher = started.watcher;
    fallbackBudget = started.budget;
  }

  if (pref === "chokidar") {
    startChokidar();
  } else {
    const ignorePatterns = options.ignorePatterns ?? buildParcelWatcherIgnorePatterns();
    activeIgnorePatterns = ignorePatterns;
    const loader = options.parcelLoader ?? loadDefaultParcelWatcher;

    if (snapshotFile || expandLinuxFolders) {
      bufferingLive = true;
    }

    void loader()
      .then(async (parcel) => {
        if (closed) {
          return;
        }
        parcelModule = parcel;
        const sub = await parcel.subscribe(
          subscribeRoot,
          (err, events) => {
            if (closed) {
              return;
            }
            if (err) {
              const message = err.message ?? String(err);
              const overflow = OVERFLOW_RE.test(message);
              const enospc = isEnospcError(err);
              if (overflow) {
                overflowCount += 1;
              }
              if (enospc) {
                degraded = true;
              }
              options.onError?.(err, { overflow, enospc });
              return;
            }
            if (Array.isArray(events) && events.length > 0) {
              if (bufferingLive) {
                bufferedLive.push(...events);
              } else {
                enqueueNativeEvents(events);
              }
            }
          },
          { ignore: ignorePatterns },
        );
        if (closed) {
          void sub.unsubscribe().catch(() => {});
          markReady();
          return;
        }
        subscription = sub;

        await seedKnownTreeFromParcel(parcel);

        if (snapshotFile) {
          await runStartupCatchup(parcel);
        }
        bufferingLive = false;
        if (!closed && bufferedLive.length > 0) {
          const drained = bufferedLive.splice(0);
          enqueueNativeEvents(drained);
        }
        if (!closed && snapshotFile) {
          if (dirtySinceSnapshot && !commitFrozen) {
            await commitSnapshotIfQuiescent();
          }
          if (!closed && snapshotRefreshMs > 0) {
            snapshotTimer = setInterval(() => {
              if (!closed && dirtySinceSnapshot && !commitFrozen) {
                void commitSnapshotIfQuiescent();
              }
            }, snapshotRefreshMs);
            snapshotTimer.unref?.();
          }
        }
        markReady();
      })
      .catch((err) => {
        bufferingLive = false;
        bufferedLive.length = 0;
        const leakedSub = subscription;
        subscription = null;
        if (leakedSub) {
          void leakedSub.unsubscribe().catch(() => {});
        }
        if (closed) {
          markReady();
          return;
        }
        const reason = err instanceof Error ? err.message : String(err);
        startChokidar(reason);
      });
  }

  return {
    root: resolvedRoot,
    ready,
    state(): DirWatcherState {
      return {
        backend,
        degraded,
        ...(fallbackReason ? { fallbackReason } : {}),
        overflowCount,
        entries: fallbackBudget?.size ?? 0,
        refused: fallbackBudget?.refused ?? 0,
        ...(catchup ? { catchup } : {}),
      };
    },
    writeSnapshotNow(): Promise<boolean> {
      return commitSnapshotIfQuiescent();
    },
    notifyQuiescent(): void {
      if (!closed && dirtySinceSnapshot && !commitFrozen) {
        void commitSnapshotIfQuiescent();
      }
    },
    freezeSnapshots(reason: "delivery-failed" = "delivery-failed", bindingKey?: string): void {
      if (closed || !snapshotFile) {
        return;
      }
      if (bindingKey) {
        pendingFailedBindings.add(bindingKey);
      }
      commitFrozen = true;
      degraded = true;
      scheduleReindexRetry(0, reason);
    },
    async close(): Promise<void> {
      // Never write a snapshot in close(): the JS queue or downstream Fold
      // notifier may hold undelivered batches, while parcel's C++ DirTree is
      // already ahead of JS. Replaying from the last committed snapshot on
      // restart is idempotent and preserves every unconfirmed change.
      closed = true;
      bufferingLive = false;
      bufferedLive.length = 0;
      rawQueue.length = 0;
      rawQueueHead = 0;
      queue.length = 0;
      queueHead = 0;
      if (snapshotTimer) {
        clearInterval(snapshotTimer);
        snapshotTimer = null;
      }
      if (reconcileTimer) {
        clearTimeout(reconcileTimer);
        reconcileTimer = null;
      }
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      markReady();
      const sub = subscription;
      subscription = null;
      if (sub) {
        try {
          await sub.unsubscribe();
        } catch {
          /* teardown error is not actionable */
        }
      }
      const extraSubs = [...subSubscriptions.values()];
      subSubscriptions.clear();
      for (const extra of extraSubs) {
        try {
          await extra.unsubscribe();
        } catch {
          /* teardown error is not actionable */
        }
      }
      const fw = fallbackWatcher;
      fallbackWatcher = null;
      if (fw) {
        try {
          await fw.close();
        } catch {
          /* teardown error is not actionable */
        }
      }
    },
  };
}
