/**
 * Fold Change Notifier
 *
 * Collects file change events from the filesystem watcher, batches them
 * per Fold binding, and sends targeted notifications to Fold. Two binding
 * kinds share the batching machinery:
 *   - WORKSPACE bindings (`workspaces.foldProjectId`, key `ws:<id>`) — the
 *     agent `fold/` corpora.
 *   - MEMORY-SYSTEM bindings (`memory_systems.fold_project_id`, key
 *     `ms:<slug>`) — fold projects rooted at `<system_root>/memory/`. These
 *     never touch `workspaces.foldProjectId`, so without this path memory
 *     writes NEVER reach Fold on installs where Fold's own file watcher is
 *     off (every k8s tenant) — the RC-D indexing gap.
 *
 * Paths sent to Fold are relative to the PROJECT'S indexed root (Fold joins
 * them onto `root_path` verbatim — `local_path.join(file_path)` server-side).
 * For a workspace attached with `foldSubdir`, that root is
 * `<localPath>/<foldSubdir>`, NOT the workspace root: callers must pass the
 * indexed root. (Passing the workspace root double-prefixes the subdir —
 * `<ws>/fold/fold/…` — and Fold warn-skips every file, which is how subdir
 * corpora silently stopped receiving change notifications.)
 *
 * Flush triggers (whichever comes first):
 *   - 30s idle (no new changes for a binding)
 *   - 2 min max wait (since first change in the batch)
 *   - 50 changed files accumulated
 *
 * Fold dedups index jobs per project: a notify that lands while another
 * index job is queued/running gets its file list DROPPED (the response says
 * "already in progress"). Those batches are re-queued with a delay and
 * bounded retries so changes aren't lost behind a long-running job.
 */

import { relativeWithin } from "../canon/paths.js";
import { foldNotifyChanges, foldNotifyChangesForMemorySystem } from "../knowledge/fold-manager.js";
import type { PluginLogger } from "../plugins/types.js";
import { workspaceGet } from "../workspaces/manager.js";

const DEBOUNCE_MS = 30_000;
const MAX_WAIT_MS = 2 * 60_000;
const MAX_FILES = 50;
/** Re-queue delay + cap when Fold reports an index job already in progress. */
const RETRY_DELAY_MS = 60_000;
const MAX_RETRIES = 5;

export type FoldBindingTarget = { kind: "workspace"; workspaceId: string } | { kind: "memory-system"; slug: string };

type BindingTarget = FoldBindingTarget;

type PendingBatch = {
  key: string;
  target: BindingTarget;
  /** The fold project's indexed root — relative paths are computed from here. */
  indexedRoot: string;
  changed: Set<string>;
  removed: Set<string>;
  firstChangeAt: number;
  retryCount: number;
  debounceTimer: ReturnType<typeof setTimeout>;
  maxWaitTimer: ReturnType<typeof setTimeout>;
};

export type FoldChangeNotifierStats = {
  pendingWorkspaces: number;
  totalPendingFiles: number;
  flushCount: number;
  inFlightFlushes?: number;
  retryingBatches?: number;
  failureCount?: number;
};

export type FoldDeliveryFailureInfo = {
  key: string;
  target: FoldBindingTarget;
  indexedRoot: string;
  reason: string;
};

export type FoldChangeNotifierCallbacks = {
  /** Invoked when pending batches, in-flight sends, and retry timers all reach zero cleanly. */
  onIdle?: () => void;
  /** Invoked when a batch is dropped after retries or fails with a transport error. */
  onDeliveryFailure?: (info: FoldDeliveryFailureInfo) => void;
};

export function createFoldChangeNotifier(logger?: PluginLogger, callbacks?: FoldChangeNotifierCallbacks) {
  const batches = new Map<string, PendingBatch>();
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;
  let flushCount = 0;
  let inFlightCount = 0;
  let failureCount = 0;

  function isQuiescent(): boolean {
    return batches.size === 0 && inFlightCount === 0 && retryTimers.size === 0;
  }

  function maybeNotifyIdle(): void {
    if (!stopped && isQuiescent()) {
      callbacks?.onIdle?.();
    }
  }

  function targetKey(target: BindingTarget): string {
    return target.kind === "workspace" ? `ws:${target.workspaceId}` : `ms:${target.slug}`;
  }

  function describe(target: BindingTarget): string {
    return target.kind === "workspace" ? `workspace=${target.workspaceId}` : `memory-system=${target.slug}`;
  }

  /** Re-verify the binding at flush time (rows can detach/heal between record
   *  and flush) and send. Returns null when the binding is gone. */
  async function send(
    target: BindingTarget,
    files: { changed: string[]; removed: string[] },
  ): Promise<{ job_id: string; message: string } | null> {
    if (target.kind === "workspace") {
      const ws = await workspaceGet(target.workspaceId);
      if (!ws?.foldProjectId) {
        logger?.info?.(`[fold-notify] skipping ${describe(target)} (no Fold project attached)`);
        return null;
      }
      return foldNotifyChanges(target.workspaceId, files);
    }
    const result = await foldNotifyChangesForMemorySystem(target.slug, files);
    if (!result) {
      // Unbound row (or fold unconfigured). Say so — a silent drop here cost
      // a live debugging session: every tenant row was unbound and the
      // notifier looked broken when it was actually declining correctly.
      logger?.info?.(`[fold-notify] skipping ${describe(target)} (no fold binding on the registry row)`);
    }
    return result;
  }

  function flush(key: string): void {
    const batch = batches.get(key);
    if (!batch) {
      return;
    }

    clearTimeout(batch.debounceTimer);
    clearTimeout(batch.maxWaitTimer);
    batches.delete(key);

    const changed = [...batch.changed];
    const removed = [...batch.removed];
    if (changed.length + removed.length === 0) {
      return;
    }

    inFlightCount += 1;
    send(batch.target, { changed, removed })
      .then((result) => {
        if (!result) {
          return;
        }
        // Fold dedups index jobs: if one is already queued/running for this
        // project, our file list was DROPPED (the pre-existing job may not
        // cover it). Re-queue the batch so the changes land once the running
        // job finishes. After MAX_RETRIES the batch is genuinely given up and
        // said so in the warning below: snapshot commits freeze and a bounded
        // incremental reindex is retried with backoff until Fold accepts it.
        if (/already in progress/i.test(result.message ?? "")) {
          if (batch.retryCount >= MAX_RETRIES) {
            failureCount += 1;
            logger?.warn?.(
              `[fold-notify] dropped ${describe(batch.target)} after ${MAX_RETRIES} retries (Fold busy); ${changed.length + removed.length} file(s) await the next reindex`,
            );
            callbacks?.onDeliveryFailure?.({
              key: batch.key,
              target: batch.target,
              indexedRoot: batch.indexedRoot,
              reason: "dropped_after_retries",
            });
            return;
          }
          logger?.info?.(
            `[fold-notify] Fold busy for ${describe(batch.target)}; re-queueing ${changed.length + removed.length} file(s) (retry ${batch.retryCount + 1}/${MAX_RETRIES})`,
          );
          const timer = setTimeout(() => {
            retryTimers.delete(timer);
            if (stopped) {
              return;
            }
            for (const rel of changed) {
              enqueue(batch.target, batch.indexedRoot, rel, "changed", batch.retryCount + 1);
            }
            for (const rel of removed) {
              enqueue(batch.target, batch.indexedRoot, rel, "removed", batch.retryCount + 1);
            }
          }, RETRY_DELAY_MS);
          timer.unref?.();
          retryTimers.add(timer);
          return;
        }
        flushCount++;
        logger?.info?.(
          `[fold-notify] sent ${describe(batch.target)} changed=${changed.length} removed=${removed.length} job=${result.job_id}`,
        );
      })
      .catch((err) => {
        failureCount += 1;
        const msg = err instanceof Error ? err.message : String(err);
        logger?.warn?.(`[fold-notify] failed ${describe(batch.target)}: ${msg}`);
        callbacks?.onDeliveryFailure?.({
          key: batch.key,
          target: batch.target,
          indexedRoot: batch.indexedRoot,
          reason: msg,
        });
      })
      .finally(() => {
        inFlightCount = Math.max(0, inFlightCount - 1);
        maybeNotifyIdle();
      });
  }

  function resetDebounce(batch: PendingBatch): void {
    clearTimeout(batch.debounceTimer);
    batch.debounceTimer = setTimeout(() => flush(batch.key), DEBOUNCE_MS);
  }

  /**
   * Through the canon API: `indexedRoot` comes off a PERSISTED
   * `workspaces.localPath` or `memory_systems.system_root`, while
   * `absolutePath` is a chokidar event path spelled by the watcher root. Raw,
   * a spelling mismatch produced `../...`, the caller's bail dropped the
   * notification and Fold never reindexed. The remainder is sent to Fold
   * verbatim, so it must be the one measured against the spelling that
   * matched. `null` (outside) is returned as `".."` so the existing bail
   * still fires.
   */
  function toRelativePath(absolutePath: string, indexedRoot: string): string {
    const rel = relativeWithin(indexedRoot, absolutePath);
    return rel === null ? ".." : rel.replace(/\\/g, "/");
  }

  /** Shared record path. `rel` is already project-root-relative. */
  function enqueue(
    target: BindingTarget,
    indexedRoot: string,
    rel: string,
    kind: "changed" | "removed",
    retryCount = 0,
  ): void {
    const key = targetKey(target);
    let batch = batches.get(key);
    if (!batch) {
      batch = {
        key,
        target,
        indexedRoot,
        changed: new Set(),
        removed: new Set(),
        firstChangeAt: Date.now(),
        retryCount,
        debounceTimer: setTimeout(() => flush(key), DEBOUNCE_MS),
        maxWaitTimer: setTimeout(() => flush(key), MAX_WAIT_MS),
      };
      batches.set(key, batch);
    } else {
      batch.retryCount = Math.max(batch.retryCount, retryCount);
      resetDebounce(batch);
    }

    if (kind === "removed") {
      batch.changed.delete(rel);
      batch.removed.add(rel);
    } else {
      // fs.watch 'rename' can mean create or delete; we can't distinguish
      // without a stat call. Record as changed -- Fold warn-skips missing files.
      batch.changed.add(rel);
    }

    if (batch.changed.size + batch.removed.size >= MAX_FILES) {
      flush(key);
    }
  }

  function record(
    target: BindingTarget,
    indexedRoot: string,
    absolutePath: string,
    kind: "changed" | "removed",
    precomputedRelativePath?: string,
  ): void {
    const rel =
      precomputedRelativePath !== undefined
        ? precomputedRelativePath.replace(/\\/g, "/")
        : toRelativePath(absolutePath, indexedRoot);
    // path-comparison-allow: `rel` is the remainder `toRelativePath` (or the
    // caller's `ContainingPathIndex.match`) already measured through the canon
    // API; `".."` is its "outside" sentinel.
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../")) {
      return;
    }
    // Never send job data to Fold -- it should not be indexed
    if (rel.startsWith("jobs/") || rel === "jobs") {
      return;
    }
    enqueue(target, indexedRoot, rel, kind);
  }

  return {
    /**
     * Record a file change for a WORKSPACE fold binding. `indexedRoot` is the
     * fold project's root — `<localPath>/<foldSubdir>` when a subdir is
     * attached, the workspace root otherwise. Paths sent to Fold are relative
     * to it. Callers that already resolved the relative path via
     * `ContainingPathIndex` can pass `precomputedRelativePath` to avoid a
     * redundant per-event `relativeWithin` / `realpathSync`.
     */
    recordChange(
      workspaceId: string,
      indexedRoot: string,
      absolutePath: string,
      eventType: "rename" | "change",
      precomputedRelativePath?: string,
    ): void {
      void eventType; // both map to "changed"; deletions go via recordRemoval
      record({ kind: "workspace", workspaceId }, indexedRoot, absolutePath, "changed", precomputedRelativePath);
    },

    /**
     * Record a file removal for a WORKSPACE fold binding. Use when the event
     * source knows the file was deleted — Fold drops the file's memories
     * instead of warn-skipping an unreadable path.
     */
    recordRemoval(
      workspaceId: string,
      indexedRoot: string,
      absolutePath: string,
      precomputedRelativePath?: string,
    ): void {
      record({ kind: "workspace", workspaceId }, indexedRoot, absolutePath, "removed", precomputedRelativePath);
    },

    /**
     * Record a file change under a MEMORY SYSTEM's indexed root
     * (`<system_root>/memory/`). The binding is re-resolved from the registry
     * row at flush time, so a heal/re-attach between record and flush is
     * picked up automatically.
     */
    recordMemorySystemChange(
      slug: string,
      indexedRoot: string,
      absolutePath: string,
      precomputedRelativePath?: string,
    ): void {
      record({ kind: "memory-system", slug }, indexedRoot, absolutePath, "changed", precomputedRelativePath);
    },

    /** Removal twin of recordMemorySystemChange. */
    recordMemorySystemRemoval(
      slug: string,
      indexedRoot: string,
      absolutePath: string,
      precomputedRelativePath?: string,
    ): void {
      record({ kind: "memory-system", slug }, indexedRoot, absolutePath, "removed", precomputedRelativePath);
    },

    /** Flush every pending batch immediately (test hook). */
    flushAll(): void {
      // oxlint-disable-next-line unicorn/no-useless-spread -- a snapshot: `flush` deletes from the batches map it is walking.
      for (const key of [...batches.keys()]) {
        flush(key);
      }
    },

    isQuiescent,

    failureSeq(): number {
      return failureCount;
    },

    stats(): FoldChangeNotifierStats {
      let totalPendingFiles = 0;
      for (const batch of batches.values()) {
        totalPendingFiles += batch.changed.size + batch.removed.size;
      }
      return {
        pendingWorkspaces: batches.size,
        totalPendingFiles,
        flushCount,
        ...(inFlightCount > 0 ? { inFlightFlushes: inFlightCount } : {}),
        ...(retryTimers.size > 0 ? { retryingBatches: retryTimers.size } : {}),
        ...(failureCount > 0 ? { failureCount } : {}),
      };
    },

    stop(): void {
      stopped = true;
      for (const batch of batches.values()) {
        clearTimeout(batch.debounceTimer);
        clearTimeout(batch.maxWaitTimer);
      }
      batches.clear();
      for (const timer of retryTimers) {
        clearTimeout(timer);
      }
      retryTimers.clear();
    },
  };
}

export type FoldChangeNotifier = ReturnType<typeof createFoldChangeNotifier>;
