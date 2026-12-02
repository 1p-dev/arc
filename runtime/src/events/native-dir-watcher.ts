import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as nodePath from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import { relativeWithin } from "../canon/paths.js";
import type { PluginLogger } from "../plugins/types.js";
import { buildParcelWatcherIgnorePatterns, isWorkspaceIgnoredRelativePath } from "../workspaces/watch-ignore.js";

/**
 * Native directory watcher adapter (`@parcel/watcher`) with bounded `chokidar`
 * fallback and restart snapshot catch-up (`writeSnapshot` / `getEventsSince`).
 *
 * Watches folders off the main thread in coalesced native batches (inotify on
 * Linux, FSEvents on macOS, ReadDirectoryChangesW on Windows) and delivers
 * large bursts in event-loop-friendly slices so a 50k-file delete never stalls
 * the gateway. On restart, diffs against a persisted per-root snapshot off the
 * main thread and replays missed changes up to {@link DEFAULT_MAX_REPLAY_EVENTS}
 * (10,000); above the cap, delegates to `onReplayCapExceeded` (bounded
 * incremental Fold reindex) and only advances the snapshot once queued so
 * missed changes are never silently dropped (`D-1202-watcher-plan-yes`).
 */

export type DirWatcherBackend = "parcel-watcher" | "chokidar-fallback";
export type DirWatcherBackendPreference = "auto" | "parcel-watcher" | "chokidar";
export type DirWatchEventKind = "create" | "update" | "delete";

export type DirWatchEvent = {
  type: DirWatchEventKind;
  path: string;
  /** Set when the underlying backend already knows the entry is a directory (chokidar). */
  isDirectory?: boolean;
};

export type DirWatcherCatchupStatus = "none" | "baseline" | "replayed" | "reindex-queued" | "reindex-failed";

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
  readonly overflowCount: number;
  readonly entries: number;
  readonly refused: number;
  readonly catchup?: DirWatcherCatchupInfo;
};

export type DirWatcherHandle = {
  readonly root: string;
  readonly ready: Promise<void>;
  state(): DirWatcherState;
  /** Persist a snapshot now (no-op on chokidar fallback or when snapshots are disabled). */
  writeSnapshotNow(): Promise<boolean>;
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

export type DirWatcherSnapshotOptions = {
  /** Directory outside workspaces where per-root snapshot files are persisted (e.g. `<stateDir>/watcher-snapshots`). */
  dir: string;
  /** Maximum offline diff events replayed via `onBatch` (default 10,000 per `D-1202-watcher-plan-yes`). */
  maxReplayEvents?: number;
  /** Maximum age of an existing snapshot eligible for per-file replay (default 7 days). */
  maxAgeMs?: number;
  /** Periodic snapshot refresh interval when events arrived since last write (default 15 min; 0 disables timer). */
  refreshIntervalMs?: number;
  /**
   * Called when `getEventsSince` returns more than `maxReplayEvents` events.
   * Must queue one bounded incremental Fold reindex off the main thread and
   * return `true` once queued; if it returns `false` or throws, the snapshot
   * is NOT advanced so missed changes are never silently dropped.
   */
  onReplayCapExceeded?: (info: { root: string; eventCount: number; cap: number }) => Promise<boolean> | boolean;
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

const DEFAULT_BATCH_SLICE_SIZE = 500;
export const DEFAULT_MAX_REPLAY_EVENTS = 10_000;
const DEFAULT_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_SNAPSHOT_REFRESH_MS = 15 * 60_000;
const SHUTDOWN_SNAPSHOT_TIMEOUT_MS = 2_000;
const OVERFLOW_RE = /overflow|IN_Q_OVERFLOW/i;

let defaultParcelPromise: Promise<ParcelWatcherModule> | null = null;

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

function defaultChokidarFallback(
  root: string,
  onEvent: (event: DirWatchEvent) => void,
  onReady: () => void,
  onError: (err: unknown) => void,
): { watcher: FSWatcher; budget?: ChokidarBudgetLike } {
  const resolvedRoot = nodePath.resolve(root);
  const watcher = chokidar.watch(root, {
    ignored: (p: string) => {
      const rel = relativeWithin(resolvedRoot, nodePath.resolve(p), { realpath: false });
      if (!rel) {
        return false;
      }
      return isWorkspaceIgnoredRelativePath(rel);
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
    const isDirectory = eventType === "addDir" || eventType === "unlinkDir";
    onEvent({ type, path: changedPath, isDirectory });
  });
  return { watcher };
}

function isEnospcError(err: unknown): boolean {
  if (typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "ENOSPC") {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\bENOSPC\b|no space left on device|System limit for number of file watchers/i.test(msg);
}

/**
 * Start watching `options.root` with `@parcel/watcher` (default) or bounded
 * `chokidar` fallback.
 */
export function watchDirectory(options: WatchDirectoryOptions): DirWatcherHandle {
  const resolvedRoot = nodePath.resolve(options.root);
  const rootKey = options.canonicalRoot ? nodePath.resolve(options.canonicalRoot) : resolvedRoot;
  const isIgnoredRel = options.isIgnoredRelative ?? isWorkspaceIgnoredRelativePath;
  const sliceSize = Math.max(1, options.batchSliceSize ?? DEFAULT_BATCH_SLICE_SIZE);
  const pref = resolveWatcherBackendPreference(options.backend);
  const fallbackFactory = options.createChokidarFallback ?? defaultChokidarFallback;
  const snapshotOpts = options.snapshot;
  const snapshotFile = snapshotOpts ? snapshotPathForRoot(snapshotOpts.dir, rootKey) : null;
  const maxReplayEvents = Math.max(1, snapshotOpts?.maxReplayEvents ?? DEFAULT_MAX_REPLAY_EVENTS);
  const snapshotMaxAgeMs = snapshotOpts?.maxAgeMs ?? DEFAULT_SNAPSHOT_MAX_AGE_MS;
  const snapshotRefreshMs = snapshotOpts?.refreshIntervalMs ?? DEFAULT_SNAPSHOT_REFRESH_MS;

  let backend: DirWatcherBackend = pref === "chokidar" ? "chokidar-fallback" : "parcel-watcher";
  let degraded = false;
  let fallbackReason: string | undefined;
  let overflowCount = 0;
  let catchup: DirWatcherCatchupInfo | undefined;
  let closed = false;
  let dirtySinceSnapshot = false;
  let snapshotWriteInFlight: Promise<boolean> | null = null;
  let snapshotTimer: ReturnType<typeof setInterval> | null = null;
  let parcelModule: ParcelWatcherModule | null = null;
  let activeIgnorePatterns: Array<string | RegExp> | undefined;
  let subscription: ParcelWatcherSubscription | null = null;
  let fallbackWatcher: FSWatcher | null = null;
  let fallbackBudget: ChokidarBudgetLike | undefined;

  // Live events arriving while startup `getEventsSince` runs are buffered so
  // nothing between the old snapshot and live attach is lost.
  let bufferingLive = false;
  const bufferedLive: ParcelWatcherEvent[] = [];

  // Chunked event dispatcher: keeps main-thread turns bounded during large bursts.
  const queue: DirWatchEvent[] = [];
  let queueHead = 0;
  let draining = false;

  function drainSlice(): void {
    draining = false;
    if (closed || queueHead >= queue.length) {
      queue.length = 0;
      queueHead = 0;
      return;
    }
    const end = Math.min(queue.length, queueHead + sliceSize);
    const slice = queue.slice(queueHead, end);
    queueHead = end;
    if (queueHead >= queue.length) {
      queue.length = 0;
      queueHead = 0;
    }
    options.onBatch(slice);
    if (!closed && queueHead < queue.length) {
      draining = true;
      setImmediate(drainSlice);
    }
  }

  function filterNativeEvents(rawEvents: readonly ParcelWatcherEvent[]): DirWatchEvent[] {
    const out: DirWatchEvent[] = [];
    for (const ev of rawEvents) {
      const abs = nodePath.resolve(ev.path);
      const rel = relativeWithin(resolvedRoot, abs, { realpath: false });
      if (rel && isIgnoredRel(rel)) {
        continue;
      }
      out.push({ type: ev.type, path: abs });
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
    if (queueHead < queue.length && !draining) {
      // Deliver small batches immediately; yield between subsequent slices.
      drainSlice();
    }
  }

  function enqueueNativeEvents(rawEvents: readonly ParcelWatcherEvent[]): void {
    if (closed || rawEvents.length === 0) {
      return;
    }
    dirtySinceSnapshot = true;
    const filtered = filterNativeEvents(rawEvents);
    enqueueFilteredEvents(filtered);
  }

  async function writeSnapshotAtomic(): Promise<boolean> {
    if (!snapshotFile || !parcelModule || typeof parcelModule.writeSnapshot !== "function") {
      return false;
    }
    if (snapshotWriteInFlight) {
      return snapshotWriteInFlight;
    }
    const writeFn = parcelModule.writeSnapshot.bind(parcelModule);
    const task = (async () => {
      const tmpPath = `${snapshotFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      try {
        await fs.promises.mkdir(nodePath.dirname(snapshotFile), { recursive: true });
        await writeFn(resolvedRoot, tmpPath, { ignore: activeIgnorePatterns });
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

  async function runStartupCatchup(parcel: ParcelWatcherModule): Promise<void> {
    if (!snapshotFile || !snapshotOpts || closed) {
      return;
    }
    let hasUsableSnapshot = false;
    try {
      const st = await fs.promises.stat(snapshotFile);
      if (st.isFile() && st.size > 0 && Date.now() - st.mtimeMs <= snapshotMaxAgeMs) {
        hasUsableSnapshot = true;
      }
    } catch {
      hasUsableSnapshot = false;
    }

    if (!hasUsableSnapshot || typeof parcel.getEventsSince !== "function") {
      catchup = { status: "baseline", eventCount: 0, at: Date.now() };
      await writeSnapshotAtomic();
      return;
    }

    let rawMissed: ParcelWatcherEvent[];
    try {
      rawMissed = await parcel.getEventsSince(resolvedRoot, snapshotFile, { ignore: activeIgnorePatterns });
    } catch (err) {
      options.logger?.warn?.(
        `[native-dir-watcher] snapshot diff failed for root=${resolvedRoot} (${err instanceof Error ? err.message : String(err)}); writing fresh baseline`,
      );
      catchup = { status: "baseline", eventCount: 0, at: Date.now() };
      await writeSnapshotAtomic();
      return;
    }

    if (closed) {
      return;
    }

    const filtered = filterNativeEvents(rawMissed);
    if (filtered.length <= maxReplayEvents) {
      catchup = { status: "replayed", eventCount: filtered.length, cap: maxReplayEvents, at: Date.now() };
      if (filtered.length > 0) {
        options.logger?.info?.(
          `[native-dir-watcher] startup catch-up root=${resolvedRoot} replaying ${filtered.length} offline event(s)`,
        );
        enqueueFilteredEvents(filtered);
      }
      await writeSnapshotAtomic();
      return;
    }

    // Above the replay cap: queue one bounded incremental Fold reindex off the
    // main thread and surface it on health. Never advance the snapshot unless
    // queueing succeeded, or missed changes would be silently dropped
    // (`D-1202-watcher-plan-yes`).
    options.logger?.warn?.(
      `[native-dir-watcher] startup catch-up root=${resolvedRoot} saw ${filtered.length} offline events (> cap ${maxReplayEvents}); queueing bounded incremental Fold reindex`,
    );
    let queued = false;
    try {
      queued =
        (await snapshotOpts.onReplayCapExceeded?.({
          root: resolvedRoot,
          eventCount: filtered.length,
          cap: maxReplayEvents,
        })) === true;
    } catch (err) {
      options.logger?.warn?.(
        `[native-dir-watcher] incremental Fold reindex queueing failed for root=${resolvedRoot}: ${err instanceof Error ? err.message : String(err)}`,
      );
      queued = false;
    }

    if (queued) {
      catchup = { status: "reindex-queued", eventCount: filtered.length, cap: maxReplayEvents, at: Date.now() };
      await writeSnapshotAtomic();
    } else {
      degraded = true;
      catchup = { status: "reindex-failed", eventCount: filtered.length, cap: maxReplayEvents, at: Date.now() };
    }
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
      options.logger?.warn?.(
        `[native-dir-watcher] @parcel/watcher unavailable for root=${resolvedRoot} (${reason}); falling back to bounded chokidar`,
      );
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

    if (snapshotFile) {
      bufferingLive = true;
    }

    void loader()
      .then(async (parcel) => {
        if (closed) {
          return;
        }
        parcelModule = parcel;
        const sub = await parcel.subscribe(
          resolvedRoot,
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

        if (snapshotFile) {
          await runStartupCatchup(parcel);
          bufferingLive = false;
          if (!closed && bufferedLive.length > 0) {
            const drained = bufferedLive.splice(0);
            enqueueNativeEvents(drained);
          }
          if (!closed && snapshotRefreshMs > 0) {
            snapshotTimer = setInterval(() => {
              if (!closed && dirtySinceSnapshot) {
                void writeSnapshotAtomic();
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
      return writeSnapshotAtomic();
    },
    async close(): Promise<void> {
      const shouldFlushSnapshot = !closed && dirtySinceSnapshot && Boolean(snapshotFile) && Boolean(subscription);
      closed = true;
      bufferingLive = false;
      bufferedLive.length = 0;
      queue.length = 0;
      queueHead = 0;
      if (snapshotTimer) {
        clearInterval(snapshotTimer);
        snapshotTimer = null;
      }
      markReady();
      if (shouldFlushSnapshot) {
        await Promise.race([
          writeSnapshotAtomic(),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), SHUTDOWN_SNAPSHOT_TIMEOUT_MS)),
        ]).catch(() => false);
      }
      const sub = subscription;
      subscription = null;
      if (sub) {
        try {
          await sub.unsubscribe();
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
