import * as nodePath from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import type { PluginLogger } from "../plugins/types.js";
import { buildParcelWatcherIgnorePatterns, isWorkspaceIgnoredRelativePath } from "../workspaces/watch-ignore.js";

/**
 * Native directory watcher adapter (`@parcel/watcher`) with bounded `chokidar`
 * fallback.
 *
 * Watches folders off the main thread in coalesced native batches (inotify on
 * Linux, FSEvents on macOS, ReadDirectoryChangesW on Windows) and delivers
 * large bursts in event-loop-friendly slices so a 50k-file delete never stalls
 * the gateway. If the native binary cannot load or attach on an unsupported
 * platform, falls back cleanly to the bounded `chokidar` watcher and exposes
 * the degraded state in `state()`.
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

export type DirWatcherState = {
  readonly backend: DirWatcherBackend;
  readonly degraded: boolean;
  readonly fallbackReason?: string;
  readonly overflowCount: number;
  readonly entries: number;
  readonly refused: number;
};

export type DirWatcherHandle = {
  readonly root: string;
  readonly ready: Promise<void>;
  state(): DirWatcherState;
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

export type WatchDirectoryOptions = {
  root: string;
  /** Pre-resolved canonical form of `root`, if different (anchors native ignore regexes on both spellings). */
  canonicalRoot?: string;
  onBatch: (events: readonly DirWatchEvent[]) => void;
  /** Relative-path filter evaluated strictly below `root` (defaults to shared `isWorkspaceIgnoredRelativePath`). */
  isIgnoredRelative?: (relativePath: string) => boolean;
  /** Override native ignore patterns (defaults to root-anchored `buildParcelWatcherIgnorePatterns`). */
  ignorePatterns?: RegExp[];
  /** Maximum events processed per event-loop turn before yielding via `setImmediate`. */
  batchSliceSize?: number;
  /** Backend selection (`PLAYER_ONE_WATCHER_BACKEND=chokidar` overrides `"auto"`). */
  backend?: DirWatcherBackendPreference;
  /** Injectable `@parcel/watcher` loader (tests). */
  parcelLoader?: () => Promise<ParcelWatcherModule>;
  /** Bounded `chokidar` factory used when falling back or explicitly selecting `chokidar`. */
  createChokidarFallback?: ChokidarFallbackFactory;
  onError?: (err: Error, info: { overflow: boolean; enospc: boolean }) => void;
  logger?: PluginLogger;
};

const DEFAULT_BATCH_SLICE_SIZE = 500;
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

function defaultChokidarFallback(
  root: string,
  onEvent: (event: DirWatchEvent) => void,
  onReady: () => void,
  onError: (err: unknown) => void,
): { watcher: FSWatcher } {
  const resolvedRoot = nodePath.resolve(root);
  const watcher = chokidar.watch(root, {
    ignored: (p: string) => {
      const rel = nodePath.relative(resolvedRoot, nodePath.resolve(p));
      if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) {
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
  return /\bENOSPC\b|no space left on device|inotify/i.test(msg);
}

/**
 * Start watching `options.root` with `@parcel/watcher` (default) or bounded
 * `chokidar` fallback.
 */
export function watchDirectory(options: WatchDirectoryOptions): DirWatcherHandle {
  const resolvedRoot = nodePath.resolve(options.root);
  const canonicalRoot = options.canonicalRoot ? nodePath.resolve(options.canonicalRoot) : undefined;
  const isIgnoredRel = options.isIgnoredRelative ?? isWorkspaceIgnoredRelativePath;
  const sliceSize = Math.max(1, options.batchSliceSize ?? DEFAULT_BATCH_SLICE_SIZE);
  const pref = resolveWatcherBackendPreference(options.backend);
  const fallbackFactory = options.createChokidarFallback ?? defaultChokidarFallback;

  let backend: DirWatcherBackend = pref === "chokidar" ? "chokidar-fallback" : "parcel-watcher";
  let degraded = false;
  let fallbackReason: string | undefined;
  let overflowCount = 0;
  let closed = false;
  let subscription: ParcelWatcherSubscription | null = null;
  let fallbackWatcher: FSWatcher | null = null;
  let fallbackBudget: ChokidarBudgetLike | undefined;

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

  function enqueueNativeEvents(rawEvents: readonly ParcelWatcherEvent[]): void {
    if (closed || rawEvents.length === 0) {
      return;
    }
    for (const ev of rawEvents) {
      const abs = nodePath.resolve(ev.path);
      // path-comparison-allow: single watcher root against its own native event path.
      const rel = nodePath.relative(resolvedRoot, abs);
      if (rel && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && isIgnoredRel(rel)) {
        continue;
      }
      queue.push({ type: ev.type, path: abs });
    }
    if (queueHead < queue.length && !draining) {
      // Deliver small batches immediately; yield between subsequent slices.
      drainSlice();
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
    const rootsToAnchor =
      canonicalRoot && canonicalRoot !== resolvedRoot ? [resolvedRoot, canonicalRoot] : [resolvedRoot];
    const ignorePatterns = options.ignorePatterns ?? buildParcelWatcherIgnorePatterns(rootsToAnchor);
    const loader = options.parcelLoader ?? loadDefaultParcelWatcher;

    void loader()
      .then((parcel) => {
        if (closed) {
          return null;
        }
        return parcel.subscribe(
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
              enqueueNativeEvents(events);
            }
          },
          { ignore: ignorePatterns },
        );
      })
      .then((sub) => {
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
        markReady();
      })
      .catch((err) => {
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
      };
    },
    async close(): Promise<void> {
      closed = true;
      queue.length = 0;
      queueHead = 0;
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
