import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import { relativeWithin } from "../canon/paths.js";
import type { PluginLogger } from "../plugins/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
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
 *   `getEventsSince`; hosts should raise `fs.inotify.max_queued_events >= 262144`.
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
  writeSnapshot?(dir: string, snapshot: string, opts?: { ignore?: Array<string | RegExp> }): Promise<string>;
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
const SUB_SUBSCRIBE_CONCURRENCY = 16;
const UNSUBSCRIBE_SLICE_SIZE = 64;
const SEED_PARSE_YIELD_EVERY = 500;
const DIFF_FILTER_YIELD_EVERY = 1_000;
// Strictly above @parcel/watcher's 500 ms C++ debounce so post-burst readdir
// runs after an active copy/delete burst finishes rather than mid-flight.
const RECONCILE_SETTLE_MS = 600;
// Keep emitted delete dedup entries past @parcel/watcher's 500 ms C++ debounce
// plus host load jitter so native delete callbacks arriving after
// `runPostBurstReconcile()` or `untrackTreeInto()` do not re-emit the same path.
const DELETE_DEDUP_TTL_MS = 2_000;
const MAX_BURST_EMITTED_DELETES = 65_536;
// Keep recently untracked directory paths longer than `DELETE_DEDUP_TTL_MS` so
// even a stalled native delete arriving past the dedup window still carries
// `isDirectory: true` instead of being misclassified as a file removal for Fold.
const RECENTLY_DELETED_DIR_TTL_MS = 10_000;
const MAX_RECENTLY_DELETED_DIRS = 16_384;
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

type SubSubscriptionEntry = {
  readonly path: string;
  active: boolean;
  sub: ParcelWatcherSubscription | null;
};

type SubTrieNode = {
  parent: SubTrieNode | null;
  key: string;
  entry: SubSubscriptionEntry | null;
  /** Number of active entries at this node and all its descendants. */
  count: number;
  children: Map<string, SubTrieNode>;
};

function createSubTrieNode(parent: SubTrieNode | null, key: string): SubTrieNode {
  return { parent, key, entry: null, count: 0, children: new Map() };
}

/**
 * Segment-indexed prefix tree for Linux `@parcel/watcher` sub-subscriptions.
 *
 * Keeps lookup (`has`/`reserve`) in O(depth) with zero `path.resolve` calls and
 * teardown (`teardownUnder`) in O(depth + k) where `k` is the exact number of
 * subscriptions removed under the deleted prefix, avoiding O(deletes × subs)
 * full-map scans during bulk deletes.
 */
function createSubSubscriptionIndex() {
  const rootNode = createSubTrieNode(null, "");
  const sep = nodePath.sep;

  function findNode(normalizedPath: string): SubTrieNode | null {
    const len = normalizedPath.length;
    let node: SubTrieNode = rootNode;
    let start = 0;
    while (start < len) {
      const idx = normalizedPath.indexOf(sep, start);
      const end = idx === -1 ? len : idx;
      if (end > start) {
        const child = node.children.get(normalizedPath.slice(start, end));
        if (!child) {
          return null;
        }
        node = child;
      }
      if (idx === -1) {
        break;
      }
      start = idx + 1;
    }
    return node;
  }

  function decrementAncestors(startNode: SubTrieNode | null, delta: number): void {
    let cur = startNode;
    while (cur) {
      cur.count -= delta;
      const parent = cur.parent;
      if (cur.count === 0 && parent) {
        parent.children.delete(cur.key);
      }
      cur = parent;
    }
  }

  function collectSubtreeEntries(startNode: SubTrieNode, onRemoved: (entry: SubSubscriptionEntry) => void): void {
    const stack: SubTrieNode[] = [startNode];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.entry) {
        const entry = node.entry;
        node.entry = null;
        entry.active = false;
        onRemoved(entry);
      }
      if (node.children.size > 0) {
        for (const child of node.children.values()) {
          stack.push(child);
        }
        node.children.clear();
      }
      node.count = 0;
    }
  }

  return {
    get size(): number {
      return rootNode.count;
    },
    has(normalizedPath: string): boolean {
      if (rootNode.count === 0) {
        return false;
      }
      const node = findNode(normalizedPath);
      return node !== null && node.entry !== null;
    },
    reserve(normalizedPath: string): SubSubscriptionEntry | null {
      const len = normalizedPath.length;
      let node: SubTrieNode = rootNode;
      let start = 0;
      while (start < len) {
        const idx = normalizedPath.indexOf(sep, start);
        const end = idx === -1 ? len : idx;
        if (end > start) {
          const seg = normalizedPath.slice(start, end);
          let child = node.children.get(seg);
          if (!child) {
            child = createSubTrieNode(node, seg);
            node.children.set(seg, child);
          }
          node = child;
        }
        if (idx === -1) {
          break;
        }
        start = idx + 1;
      }
      if (node.entry !== null) {
        return null;
      }
      const entry: SubSubscriptionEntry = { path: normalizedPath, active: true, sub: null };
      node.entry = entry;
      let anc: SubTrieNode | null = node;
      while (anc) {
        anc.count += 1;
        anc = anc.parent;
      }
      return entry;
    },
    removeExact(normalizedPath: string, expected: SubSubscriptionEntry): boolean {
      const node = findNode(normalizedPath);
      if (!node || node.entry !== expected) {
        return false;
      }
      node.entry = null;
      expected.active = false;
      decrementAncestors(node, 1);
      return true;
    },
    teardownUnder(normalizedPrefix: string, onRemoved: (entry: SubSubscriptionEntry) => void): number {
      if (rootNode.count === 0) {
        return 0;
      }
      const target = findNode(normalizedPrefix);
      if (!target || target.count === 0) {
        return 0;
      }
      const removed = target.count;
      if (target === rootNode) {
        collectSubtreeEntries(rootNode, onRemoved);
        return removed;
      }
      const parent = target.parent!;
      parent.children.delete(target.key);
      target.parent = null;
      decrementAncestors(parent, removed);
      collectSubtreeEntries(target, onRemoved);
      return removed;
    },
    teardownStrictDescendants(normalizedPrefix: string, onRemoved: (entry: SubSubscriptionEntry) => void): number {
      if (rootNode.count === 0) {
        return 0;
      }
      const target = findNode(normalizedPrefix);
      if (!target || target.children.size === 0) {
        return 0;
      }
      const removed = target.count - (target.entry ? 1 : 0);
      if (removed <= 0) {
        return 0;
      }
      const detachedChildren = Array.from(target.children.values());
      target.children.clear();
      decrementAncestors(target, removed);
      for (const child of detachedChildren) {
        child.parent = null;
        collectSubtreeEntries(child, onRemoved);
      }
      return removed;
    },
    clearAll(onRemoved: (entry: SubSubscriptionEntry) => void): void {
      if (rootNode.count === 0) {
        return;
      }
      collectSubtreeEntries(rootNode, onRemoved);
    },
  };
}

export type ExpiringPathTracker = {
  readonly size: number;
  readonly maxEntries: number;
  add(path: string, now?: number): void;
  has(path: string, now?: number): boolean;
  delete(path: string): boolean;
  prune(now?: number): number;
  earliestExpiry(): number | undefined;
  clear(): void;
};

/**
 * Bounded insertion-ordered TTL tracker for watcher path deduplication and
 * recent directory-delete classification.
 *
 * Uses monotonic `performance.now()` by default and refreshes insertion order
 * (`delete` + `set`) on every `add()`, so expiry deadlines stay non-decreasing:
 * `prune(now)` stops at the first unexpired entry in O(k_expired), and
 * `maxEntries` evicts the oldest entries in O(1) so large bursts stay bounded.
 */
export function createExpiringPathTracker(ttlMs: number, maxEntries: number): ExpiringPathTracker {
  const entries = new Map<string, number>();
  const safeTtlMs = Math.max(1, ttlMs);
  const safeMaxEntries = Math.max(1, maxEntries);

  function prune(now = performance.now()): number {
    let removed = 0;
    for (const [key, expiresAt] of entries) {
      if (expiresAt > now) {
        break;
      }
      entries.delete(key);
      removed += 1;
    }
    return removed;
  }

  return {
    get size(): number {
      return entries.size;
    },
    get maxEntries(): number {
      return safeMaxEntries;
    },
    add(path: string, now = performance.now()): void {
      const headExpiry = entries.values().next().value;
      if (headExpiry !== undefined && headExpiry <= now) {
        prune(now);
      }
      entries.delete(path);
      while (entries.size >= safeMaxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        entries.delete(oldest);
      }
      entries.set(path, now + safeTtlMs);
    },
    has(path: string, now = performance.now()): boolean {
      const expiresAt = entries.get(path);
      if (expiresAt === undefined) {
        return false;
      }
      if (expiresAt <= now) {
        entries.delete(path);
        return false;
      }
      return true;
    },
    delete(path: string): boolean {
      return entries.delete(path);
    },
    prune,
    earliestExpiry(): number | undefined {
      return entries.values().next().value;
    },
    clear(): void {
      entries.clear();
    },
  };
}

/**
 * Process-wide FIFO gate for `@parcel/watcher` root `subscribe()` calls.
 * Parcel's native backend serializes initial tree walks behind an internal
 * mutex, so firing four boot watchers concurrently holds four libuv file-I/O
 * threads at once while three just block on that lock. Serializing here keeps
 * boot watchers to at most one libuv thread at a time.
 */
const parcelSubscribeQueueState = resolveGlobalSingleton<{ tail: Promise<void> }>(
  Symbol.for("player-one.events.parcel-subscribe-queue"),
  () => ({ tail: Promise.resolve() }),
);

async function runSerializedParcelSubscribe<T>(fn: () => Promise<T>): Promise<T> {
  const prev = parcelSubscribeQueueState.tail;
  let release!: () => void;
  parcelSubscribeQueueState.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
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
  // - `nativelyWatchedDirs` tracks directories already watched by `root` or an
  //   active sub-subscription (via initial seed or native `create` events) so
  //   `expandCreatedDirectory` does not attach redundant overlapping sub-watchers.
  // - `subSubscriptions` holds a prefix-indexed tree of sub-watchers for newly
  //   moved-in / burst-created subdirectories that Linux `InotifyBackend` did
  //   not recursively watch.
  const knownDirs = new Set<string>();
  const dirChildren = new Map<string, Set<string>>();
  const nativelyWatchedDirs = new Set<string>();
  const subSubscriptions = createSubSubscriptionIndex();
  const pendingUnsubscribes: ParcelWatcherSubscription[] = [];
  let pendingUnsubHead = 0;
  let drainingUnsubscribes = false;
  /** Directories with subfolders that were renamed/moved away (guards against stale Linux inotify watches). */
  const movedDirPrefixes = new Set<string>();
  /** Paths whose delete was recently emitted (per-path TTL dedup past parcel's 500 ms debounce). */
  const burstEmittedDeletes = createExpiringPathTracker(DELETE_DEDUP_TTL_MS, MAX_BURST_EMITTED_DELETES);
  /** Directories recently untracked by delete/reconcile so late deletes never mis-type as files. */
  const recentlyDeletedDirs = createExpiringPathTracker(RECENTLY_DELETED_DIR_TTL_MS, MAX_RECENTLY_DELETED_DIRS);
  let burstDeletePruneTimer: ReturnType<typeof setTimeout> | null = null;
  /** Paths whose create was already emitted by `expandCreatedDirectory` in the current burst (dedup only). */
  const burstEmittedCreates = new Set<string>();
  /** Parent directories touched by deletes or creates in the current burst (for real-disk readdir reconciliation). */
  const burstTouchedParents = new Set<string>();
  /** True when the active burst included at least one native `create` event (distinguishes move from `rm -rf`). */
  let burstSawCreate = false;
  /** True once `seedKnownTreeFromParcel` successfully parsed parcel's initial DirTree. */
  let treeSeeded = false;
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
  const drainWaiters: Array<() => void> = [];

  function notifyDrainWaitersIfIdle(): void {
    if (queueHead < queue.length || rawQueueHead < rawQueue.length || draining) {
      return;
    }
    if (drainWaiters.length > 0) {
      const waiters = drainWaiters.splice(0);
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  function waitForDrain(): Promise<void> {
    if (closed || (!draining && queueHead >= queue.length && rawQueueHead >= rawQueue.length)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      drainWaiters.push(resolve);
    });
  }

  function enqueueUnsubscribe(sub: ParcelWatcherSubscription): void {
    if (closed) {
      void sub.unsubscribe().catch(() => {});
      return;
    }
    pendingUnsubscribes.push(sub);
    if (!drainingUnsubscribes) {
      drainingUnsubscribes = true;
      setImmediate(drainUnsubscribeSlice);
    }
  }

  function drainUnsubscribeSlice(): void {
    drainingUnsubscribes = false;
    if (pendingUnsubHead >= pendingUnsubscribes.length) {
      pendingUnsubscribes.length = 0;
      pendingUnsubHead = 0;
      return;
    }
    const end = Math.min(pendingUnsubscribes.length, pendingUnsubHead + UNSUBSCRIBE_SLICE_SIZE);
    for (let i = pendingUnsubHead; i < end; i++) {
      void pendingUnsubscribes[i].unsubscribe().catch(() => {});
    }
    pendingUnsubHead = end;
    if (pendingUnsubHead >= pendingUnsubscribes.length) {
      pendingUnsubscribes.length = 0;
      pendingUnsubHead = 0;
    } else if (!closed) {
      drainingUnsubscribes = true;
      setImmediate(drainUnsubscribeSlice);
    }
  }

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

  function scheduleBurstDeletePrune(): void {
    if (closed || burstDeletePruneTimer) {
      return;
    }
    const nextDeleteExpiry = burstEmittedDeletes.earliestExpiry();
    const nextDirExpiry = recentlyDeletedDirs.earliestExpiry();
    const earliest = Math.min(nextDeleteExpiry ?? Number.POSITIVE_INFINITY, nextDirExpiry ?? Number.POSITIVE_INFINITY);
    if (!Number.isFinite(earliest)) {
      return;
    }
    const delayMs = Math.max(25, Math.ceil(earliest - performance.now()) + 10);
    burstDeletePruneTimer = setTimeout(() => {
      burstDeletePruneTimer = null;
      if (closed) {
        return;
      }
      const now = performance.now();
      burstEmittedDeletes.prune(now);
      recentlyDeletedDirs.prune(now);
      scheduleBurstDeletePrune();
    }, delayMs);
    burstDeletePruneTimer.unref?.();
  }

  function clearBurstDeletedPath(callerPath: string): void {
    burstEmittedDeletes.delete(callerPath);
    recentlyDeletedDirs.delete(callerPath);
  }

  function pruneExpiredBurstDeletes(): void {
    const now = performance.now();
    burstEmittedDeletes.prune(now);
    recentlyDeletedDirs.prune(now);
    scheduleBurstDeletePrune();
  }

  function untrackTreeInto(
    callerPath: string,
    out: DirWatchEvent[],
    opts?: { recordMove?: boolean; recordEmitted?: boolean },
  ): void {
    const now = performance.now();
    const parent = nodePath.dirname(callerPath);
    const siblings = dirChildren.get(parent);
    if (siblings) {
      siblings.delete(callerPath);
      if (siblings.size === 0) {
        dirChildren.delete(parent);
      }
    }
    if (!knownDirs.has(callerPath)) {
      const wasDir = recentlyDeletedDirs.has(callerPath, now);
      if (opts?.recordEmitted) {
        burstEmittedDeletes.add(callerPath, now);
        if (wasDir) {
          recentlyDeletedDirs.add(callerPath, now);
        }
        scheduleBurstDeletePrune();
      }
      out.push({ type: "delete", path: callerPath, isDirectory: wasDir });
      return;
    }

    const dirDeletes: DirWatchEvent[] = [];
    const stack: string[] = [callerPath];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      knownDirs.delete(dir);
      nativelyWatchedDirs.delete(dir);
      const kids = dirChildren.get(dir);
      dirChildren.delete(dir);
      if (kids) {
        for (const child of kids) {
          if (knownDirs.has(child)) {
            stack.push(child);
          } else {
            if (opts?.recordEmitted) {
              burstEmittedDeletes.add(child, now);
            }
            out.push({ type: "delete", path: child, isDirectory: false });
          }
        }
      }
      recentlyDeletedDirs.add(dir, now);
      if (opts?.recordEmitted) {
        burstEmittedDeletes.add(dir, now);
      }
      dirDeletes.push({ type: "delete", path: dir, isDirectory: true });
    }
    scheduleBurstDeletePrune();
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
    let cur = callerPath;
    while (true) {
      if (movedDirPrefixes.has(cur)) {
        return true;
      }
      if (cur === resolvedRoot) {
        return false;
      }
      const parent = nodePath.dirname(cur);
      if (parent === cur) {
        return false;
      }
      cur = parent;
    }
  }

  function teardownSubSubscriptionsUnder(callerPrefix: string): void {
    subSubscriptions.teardownUnder(callerPrefix, (entry) => {
      nativelyWatchedDirs.delete(entry.path);
      if (entry.sub) {
        const sub = entry.sub;
        entry.sub = null;
        enqueueUnsubscribe(sub);
      }
    });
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
      const parsed = await parseParcelDirTreeBufferChunked(
        buf,
        (entryPath, isDir) => {
          const callerPath = toCallerPath(entryPath);
          const rel = relativeWithin(resolvedRoot, callerPath, { realpath: false });
          if (!rel || isIgnoredRel(rel)) {
            return;
          }
          trackEntry(callerPath, isDir);
          if (isDir) {
            nativelyWatchedDirs.add(callerPath);
          }
        },
        { yieldEvery: SEED_PARSE_YIELD_EVERY, isCancelled: () => closed },
      );
      if (parsed && !closed) {
        treeSeeded = true;
      }
    } catch {
      // Non-fatal: tree seeding only optimizes folder-delete expansion.
    } finally {
      await fs.promises.unlink(seedPath).catch(() => {});
    }
  }

  async function ensureSubSubscription(callerDir: string, subscribeDir: string): Promise<boolean> {
    if (closed || !parcelModule || nativelyWatchedDirs.has(callerDir)) {
      return false;
    }
    const entry = subSubscriptions.reserve(callerDir);
    if (!entry) {
      return false;
    }
    try {
      const sub = await parcelModule.subscribe(
        subscribeDir,
        (err, events) => {
          if (closed || !entry.active) {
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
      if (closed || !entry.active) {
        subSubscriptions.removeExact(callerDir, entry);
        enqueueUnsubscribe(sub);
        return false;
      }
      entry.sub = sub;
      nativelyWatchedDirs.add(callerDir);
      // Tear down any strict descendant sub-subscriptions that raced ahead of
      // this ancestor subscription: `sub` watches the entire subtree recursively.
      subSubscriptions.teardownStrictDescendants(callerDir, (desc) => {
        if (desc.sub) {
          const descSub = desc.sub;
          desc.sub = null;
          enqueueUnsubscribe(descSub);
        }
      });
      return true;
    } catch {
      // Directory may have vanished mid-burst or hit ENOSPC; handled via live events / catch-up.
      subSubscriptions.removeExact(callerDir, entry);
      return false;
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
      // that are NOT already natively watched by the root or an existing
      // subscription, BEFORE walking them so any file written during or after
      // the walk is guaranteed to be seen (zero race window) without creating
      // overlapping subscriptions.
      const immediateSubdirs: Array<{ callerPath: string; subscribePath: string }> = [];
      for (let i = 0; i < topEntries.length; i++) {
        const entry = topEntries[i];
        if (!entry.isDirectory() || entry.isSymbolicLink()) {
          continue;
        }
        const childCaller = nodePath.join(callerDir, entry.name);
        const childRel = relativeWithin(resolvedRoot, childCaller, { realpath: false });
        if (childRel && isIgnoredRel(childRel)) {
          continue;
        }
        if (nativelyWatchedDirs.has(childCaller) || subSubscriptions.has(childCaller)) {
          continue;
        }
        immediateSubdirs.push({
          callerPath: childCaller,
          subscribePath: nodePath.join(subscribeDir, entry.name),
        });
        if ((i + 1) % SEED_PARSE_YIELD_EVERY === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (closed) {
            return;
          }
        }
      }
      const newlySubscribedSubdirs = new Set<string>();
      for (let i = 0; i < immediateSubdirs.length; i += SUB_SUBSCRIBE_CONCURRENCY) {
        if (closed) {
          return;
        }
        const batch = immediateSubdirs.slice(i, i + SUB_SUBSCRIBE_CONCURRENCY);
        const results = await Promise.all(batch.map((d) => ensureSubSubscription(d.callerPath, d.subscribePath)));
        for (let j = 0; j < batch.length; j++) {
          if (results[j]) {
            newlySubscribedSubdirs.add(batch[j].callerPath);
          }
        }
        if (i + SUB_SUBSCRIBE_CONCURRENCY < immediateSubdirs.length) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      if (closed) {
        return;
      }

      // Async sliced BFS walk of the newly created directory tree.
      const stack: Array<{ callerPath: string; subscribePath: string; depth: number; underNewSub: boolean }> = [
        { callerPath: callerDir, subscribePath: subscribeDir, depth: baseDepth, underNewSub: false },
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
          const alreadyTracked = isRealDir
            ? knownDirs.has(childCaller)
            : (dirChildren.get(current.callerPath)?.has(childCaller) ?? false);
          const isNewlySubbed = isRealDir && newlySubscribedSubdirs.has(childCaller);
          // Skip subdirectories already natively watched (unless we just
          // created their sub-subscription in this call): their own native
          // create event already scheduled `expandCreatedDirectory` for them.
          const skipWatchedSubdir = isRealDir && nativelyWatchedDirs.has(childCaller) && !isNewlySubbed;
          clearBurstDeletedPath(childCaller);
          if (!alreadyTracked) {
            trackEntry(childCaller, isRealDir);
            burstEmittedCreates.add(childCaller);
            discovered.push({ type: "create", path: childCaller, isDirectory: isRealDir });
          }
          if (isRealDir && !skipWatchedSubdir && current.depth + 1 <= MAX_DIR_EXPAND_DEPTH) {
            const childUnderNewSub = current.underNewSub || isNewlySubbed;
            if (current.underNewSub) {
              // Descendant of a newly subscribed immediate subdir is recursively
              // watched by that sub-subscription.
              nativelyWatchedDirs.add(childCaller);
            }
            stack.push({
              callerPath: childCaller,
              subscribePath: nodePath.join(current.subscribePath, entry.name),
              depth: current.depth + 1,
              underNewSub: childUnderNewSub,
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
      if (
        !closed &&
        pendingDirExpansions === 0 &&
        !draining &&
        queueHead >= queue.length &&
        rawQueueHead >= rawQueue.length &&
        burstTouchedParents.size === 0
      ) {
        pruneExpiredBurstDeletes();
        burstEmittedCreates.clear();
        burstSawCreate = false;
      }
    }
  }

  /**
   * A native delete can arrive after the same file was written again: the
   * backend holds events back for its debounce. The file is there, so its
   * delete is passed on as a change to it, which reads the new content.
   *
   * Files only. A folder that was replaced may have lost some of its entries,
   * so its delete still untracks the tree and the post-burst reconcile reads
   * the disk again. Repeated deletes and moved folders have their own guards.
   */
  function isDeleteOfLiveFile(ev: DirWatchEvent): boolean {
    if (
      ev.type !== "delete" ||
      knownDirs.has(ev.path) ||
      burstEmittedDeletes.has(ev.path) ||
      isUnderMovedDirPrefix(ev.path)
    ) {
      return false;
    }
    try {
      return !fs.lstatSync(toSubscribePath(ev.path)).isDirectory();
    } catch {
      return false;
    }
  }

  function processRawSlice(rawSlice: readonly ParcelWatcherEvent[]): void {
    const filtered = filterNativeEvents(rawSlice).map((ev) =>
      isDeleteOfLiveFile(ev) ? { ...ev, type: "update" as const } : ev,
    );
    if (!expandLinuxFolders) {
      for (const ev of filtered) {
        queue.push(ev);
      }
      return;
    }

    const dirsToExpand: Array<{ callerPath: string; subscribePath: string }> = [];

    for (const ev of filtered) {
      if (ev.type === "delete") {
        burstEmittedCreates.delete(ev.path);
        // Deduplicate native deletes already emitted during this burst (either
        // by `untrackTreeInto` expansion or by an overlapping parent/sub
        // watch) — never drops an un-emitted path or a delete after recreate.
        if (burstEmittedDeletes.has(ev.path)) {
          teardownSubSubscriptionsUnder(ev.path);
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
        // re-read touched folders on disk and recover any deletes or parent
        // `rmdir`s silently dropped by Linux `IN_Q_OVERFLOW`.
        let ancestor = nodePath.dirname(ev.path);
        while (ancestor !== resolvedRoot && ancestor !== nodePath.dirname(ancestor)) {
          if (knownDirs.has(ancestor)) {
            burstTouchedParents.add(ancestor);
          }
          ancestor = nodePath.dirname(ancestor);
        }
        if (nodePath.dirname(ev.path) === resolvedRoot) {
          burstTouchedParents.add(resolvedRoot);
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
        clearBurstDeletedPath(ev.path);
        // Keep `ev.path` in `movedDirPrefixes` even when recreated at the same
        // path: recreating `n/` creates a new inode while Linux's stale inotify
        // watch descriptor stays attached to the moved inode (`n2/s`) and still
        // emits ghost deletes under `n/s/...`. Keeping the prefix armed lets
        // `stillExists` drop ghost deletes while real deletes (`!stillExists &&
        // isTracked`) still pass through.
        const isRealDir = st.isDirectory() && !st.isSymbolicLink();
        trackEntry(ev.path, isRealDir);
        if (isRealDir) {
          nativelyWatchedDirs.add(ev.path);
        }
        const parentDir = nodePath.dirname(ev.path);
        if (parentDir === resolvedRoot || knownDirs.has(parentDir)) {
          burstTouchedParents.add(parentDir);
        }
        if (!burstEmittedCreates.has(ev.path)) {
          burstEmittedCreates.add(ev.path);
          queue.push({ type: "create", path: ev.path, isDirectory: isRealDir });
        }
        if (isRealDir) {
          dirsToExpand.push({ callerPath: ev.path, subscribePath: subPath });
        }
        continue;
      }

      const subPath = toSubscribePath(ev.path);
      const wasDir = knownDirs.has(ev.path);
      let isDir = wasDir;
      try {
        // The backend reports a path deleted and created again within one
        // debounce as an update, so the disk says what is there now.
        isDir = fs.lstatSync(subPath).isDirectory();
      } catch {
        // Drop ghost updates under moved prefixes when the old path does not exist.
        if (isUnderMovedDirPrefix(ev.path)) {
          continue;
        }
      }
      const updateParent = nodePath.dirname(ev.path);
      let wasTracked = wasDir || (dirChildren.get(updateParent)?.has(ev.path) ?? false);
      if (wasTracked && wasDir !== isDir) {
        // A folder replaced by a file, or a file by a folder: the old entry is gone.
        teardownSubSubscriptionsUnder(ev.path);
        untrackTreeInto(ev.path, queue, { recordEmitted: true });
        wasTracked = false;
      }
      clearBurstDeletedPath(ev.path);
      trackEntry(ev.path, isDir);
      if (treeSeeded && !wasTracked) {
        // When IN_Q_OVERFLOW drops IN_CREATE but IN_MODIFY survives for a brand-new
        // file, promote the first sighting to `create` and reconcile its folder.
        // A folder first seen here was deleted and created again in one burst.
        if (updateParent === resolvedRoot || knownDirs.has(updateParent)) {
          burstTouchedParents.add(updateParent);
        }
        if (isDir) {
          // The backend put a watch on the new folder when it was created.
          nativelyWatchedDirs.add(ev.path);
        }
        queue.push({ type: "create", path: ev.path, isDirectory: isDir });
      } else {
        queue.push({ type: "update", path: ev.path, isDirectory: isDir });
      }
      if (treeSeeded && isDir) {
        // What was made inside a recreated folder before its new watch landed
        // sends no event. For a folder that only changed its attributes this
        // reads one level: subfolders already watched are skipped. Without the
        // seeded tree nothing counts as watched, so it would subscribe them all.
        dirsToExpand.push({ callerPath: ev.path, subscribePath: subPath });
      }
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
    } else {
      if (!closed && expandLinuxFolders) {
        if (burstTouchedParents.size > 0) {
          schedulePostBurstReconcile();
        } else if (pendingDirExpansions === 0) {
          pruneExpiredBurstDeletes();
          burstEmittedCreates.clear();
          burstSawCreate = false;
        }
      }
      notifyDrainWaitersIfIdle();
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
   * Post-burst Linux reconciliation scoped strictly to directories touched by
   * the burst (never a full tree scan):
   * - Reads the real filesystem (`lstat` + `readdir` with `withFileTypes`) for
   *   each touched parent shallowest-first (never parcel's cached `DirTree`,
   *   which also misses events when Linux `IN_Q_OVERFLOW` fires).
   * - If a touched directory vanished on disk (`ENOENT`), untracks and emits
   *   all remaining descendants (recovers dropped `rmdir`s during `rm -rf`).
   * - If a touched directory survived, diffs its live entries against the
   *   mirror in both directions — emitting any missing deletes (e.g.
   *   `rm -rf dir/*`) and, once the initial tree is seeded, any missing creates
   *   (e.g. bulk `cp` into an existing directory) in 500-entry async yields.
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
    const startEpoch = activityEpoch;
    const parents = Array.from(burstTouchedParents);
    burstTouchedParents.clear();
    pruneExpiredBurstDeletes();
    burstEmittedCreates.clear();
    burstSawCreate = false;

    try {
      if (parents.length > 0) {
        parents.sort((a, b) => a.length - b.length);
        const recovered: DirWatchEvent[] = [];
        const dirsToExpand: Array<{ callerPath: string; subscribePath: string }> = [];
        let ops = 0;

        for (const dir of parents) {
          if (closed) {
            return;
          }
          ops += 1;
          if (ops % SEED_PARSE_YIELD_EVERY === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (closed) {
              return;
            }
          }
          if (dir !== resolvedRoot && !knownDirs.has(dir)) {
            continue;
          }
          const subDir = toSubscribePath(dir);
          let gone = false;
          try {
            await fs.promises.lstat(subDir);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === "ENOENT" || code === "ENOTDIR") {
              gone = true;
            }
          }
          if (closed) {
            return;
          }
          if (gone) {
            if (dir !== resolvedRoot && knownDirs.has(dir)) {
              teardownSubSubscriptionsUnder(dir);
              untrackTreeInto(dir, recovered, { recordEmitted: true });
            }
            continue;
          }

          let dirents: fs.Dirent[];
          try {
            dirents = await fs.promises.readdir(subDir, { withFileTypes: true });
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if ((code === "ENOENT" || code === "ENOTDIR") && dir !== resolvedRoot && knownDirs.has(dir)) {
              teardownSubSubscriptionsUnder(dir);
              untrackTreeInto(dir, recovered, { recordEmitted: true });
            }
            continue;
          }
          if (closed) {
            return;
          }

          const liveNames = new Set<string>();
          const liveEntries: Array<{ name: string; callerPath: string; isRealDir: boolean }> = [];
          for (const entry of dirents) {
            const childCaller = nodePath.join(dir, entry.name);
            const childRel = relativeWithin(resolvedRoot, childCaller, { realpath: false });
            if (childRel && isIgnoredRel(childRel)) {
              continue;
            }
            clearBurstDeletedPath(childCaller);
            liveNames.add(entry.name);
            liveEntries.push({
              name: entry.name,
              callerPath: childCaller,
              isRealDir: entry.isDirectory() && !entry.isSymbolicLink(),
            });
            ops += 1;
            if (ops % SEED_PARSE_YIELD_EVERY === 0) {
              await new Promise<void>((resolve) => setImmediate(resolve));
              if (closed) {
                return;
              }
            }
          }

          // Mirror -> disk: emit deletes for tracked children missing on disk.
          const trackedKids = dirChildren.get(dir);
          if (trackedKids && trackedKids.size > 0) {
            for (const child of Array.from(trackedKids)) {
              if (!liveNames.has(nodePath.basename(child))) {
                teardownSubSubscriptionsUnder(child);
                untrackTreeInto(child, recovered, { recordEmitted: true });
              }
              ops += 1;
              if (ops % SEED_PARSE_YIELD_EVERY === 0) {
                await new Promise<void>((resolve) => setImmediate(resolve));
                if (closed) {
                  return;
                }
              }
            }
          }

          // Disk -> mirror: emit creates for live children absent from mirror.
          if (treeSeeded) {
            let foundFolder = false;
            for (const item of liveEntries) {
              clearBurstDeletedPath(item.callerPath);
              if (!dirChildren.get(dir)?.has(item.callerPath)) {
                trackEntry(item.callerPath, item.isRealDir);
                recovered.push({ type: "create", path: item.callerPath, isDirectory: item.isRealDir });
                foundFolder ||= item.isRealDir;
              }
              ops += 1;
              if (ops % SEED_PARSE_YIELD_EVERY === 0) {
                await new Promise<void>((resolve) => setImmediate(resolve));
                if (closed) {
                  return;
                }
              }
            }
            if (foundFolder) {
              // Expand from the parent: that also watches the found folder
              // itself, which no native `create` did.
              dirsToExpand.push({ callerPath: dir, subscribePath: subDir });
            }
          }
        }

        const hadLiveDuringReconcile = activityEpoch !== startEpoch;
        if (!closed && recovered.length > 0) {
          activityEpoch += 1;
          dirtySinceSnapshot = true;
          enqueueFilteredEvents(recovered);
        }
        if (!closed && dirsToExpand.length > 0) {
          for (const d of dirsToExpand) {
            void expandCreatedDirectory(d.callerPath, d.subscribePath);
          }
        }
        // If new live events arrived while we were reading disk, re-check the
        // touched parents once the new activity settles.
        if (!closed && hadLiveDuringReconcile) {
          for (const dir of parents) {
            burstTouchedParents.add(dir);
          }
        }
      }
    } finally {
      reconcileInFlight = false;
      if (!closed && burstTouchedParents.size > 0) {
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

  function scheduleDrain(): void {
    if (closed || draining) {
      return;
    }
    if (queueHead < queue.length || rawQueueHead < rawQueue.length) {
      draining = true;
      setImmediate(drainSlice);
    }
  }

  function enqueueFilteredEvents(filtered: readonly DirWatchEvent[]): void {
    if (closed || filtered.length === 0) {
      return;
    }
    for (const ev of filtered) {
      queue.push(ev);
    }
    scheduleDrain();
  }

  function enqueueNativeEvents(rawEvents: readonly ParcelWatcherEvent[]): void {
    if (closed || rawEvents.length === 0) {
      return;
    }
    activityEpoch += 1;
    dirtySinceSnapshot = true;
    for (const ev of rawEvents) {
      if (ev.type === "create") {
        burstSawCreate = true;
      }
      rawQueue.push(ev);
    }
    // Never drain synchronously inside the native callback: multiple
    // overlapping/burst callbacks would otherwise bypass `sliceSize` and pin
    // the event loop before libuv can poll I/O or run `setImmediate`.
    scheduleDrain();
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
        await waitForDrain();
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
        const sub = await runSerializedParcelSubscribe(async () => {
          if (closed) {
            return null;
          }
          return await parcel.subscribe(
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
                  for (const ev of events) {
                    bufferedLive.push(ev);
                  }
                } else {
                  enqueueNativeEvents(events);
                }
              }
            },
            { ignore: ignorePatterns },
          );
        });
        if (!sub) {
          markReady();
          return;
        }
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
      draining = false;
      notifyDrainWaitersIfIdle();
      if (snapshotTimer) {
        clearInterval(snapshotTimer);
        snapshotTimer = null;
      }
      if (reconcileTimer) {
        clearTimeout(reconcileTimer);
        reconcileTimer = null;
      }
      if (burstDeletePruneTimer) {
        clearTimeout(burstDeletePruneTimer);
        burstDeletePruneTimer = null;
      }
      burstEmittedDeletes.clear();
      recentlyDeletedDirs.clear();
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
      const extraSubs: ParcelWatcherSubscription[] = [];
      subSubscriptions.clearAll((entry) => {
        if (entry.sub) {
          extraSubs.push(entry.sub);
          entry.sub = null;
        }
      });
      if (pendingUnsubHead < pendingUnsubscribes.length) {
        for (let i = pendingUnsubHead; i < pendingUnsubscribes.length; i++) {
          extraSubs.push(pendingUnsubscribes[i]);
        }
      }
      pendingUnsubscribes.length = 0;
      pendingUnsubHead = 0;
      drainingUnsubscribes = false;
      nativelyWatchedDirs.clear();
      for (let i = 0; i < extraSubs.length; i += UNSUBSCRIBE_SLICE_SIZE) {
        const batch = extraSubs.slice(i, i + UNSUBSCRIBE_SLICE_SIZE);
        await Promise.allSettled(batch.map((extra) => extra.unsubscribe()));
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
