/**
 * Fold Change Notifier
 *
 * Collects file change events from the filesystem watcher, batches them
 * per workspace, and sends targeted notifications to Fold.
 *
 * Flush triggers (whichever comes first):
 *   - 30s idle (no new changes for a workspace)
 *   - 2 min max wait (since first change in the batch)
 *   - 50 changed files accumulated
 */

import * as nodePath from "node:path";
import type { PluginLogger } from "openclaw/plugin-sdk";
import { foldNotifyChanges } from "../tools/fold-manager.js";
import { workspaceGet } from "../tools/workspace-manager.js";

const DEBOUNCE_MS = 30_000;
const MAX_WAIT_MS = 2 * 60_000;
const MAX_FILES = 50;

type PendingBatch = {
  workspaceId: string;
  localPath: string;
  changed: Set<string>;
  removed: Set<string>;
  firstChangeAt: number;
  debounceTimer: ReturnType<typeof setTimeout>;
  maxWaitTimer: ReturnType<typeof setTimeout>;
};

export type FoldChangeNotifierStats = {
  pendingWorkspaces: number;
  totalPendingFiles: number;
  flushCount: number;
};

export function createFoldChangeNotifier(logger?: PluginLogger) {
  const batches = new Map<string, PendingBatch>();
  let flushCount = 0;

  function flush(workspaceId: string): void {
    const batch = batches.get(workspaceId);
    if (!batch) return;

    clearTimeout(batch.debounceTimer);
    clearTimeout(batch.maxWaitTimer);
    batches.delete(workspaceId);

    const changed = [...batch.changed];
    const removed = [...batch.removed];
    const total = changed.length + removed.length;

    if (total === 0) return;

    // Verify the workspace still has Fold attached before sending
    workspaceGet(workspaceId)
      .then((ws) => {
        if (!ws?.foldProjectId) {
          logger?.info?.(`[fold-notify] skipping workspace=${workspaceId} (no Fold project attached)`);
          return;
        }

        flushCount++;
        logger?.info?.(
          `[fold-notify] flushing workspace=${workspaceId} changed=${changed.length} removed=${removed.length}`,
        );

        return foldNotifyChanges(workspaceId, { changed, removed });
      })
      .then((result) => {
        if (result) {
          logger?.info?.(`[fold-notify] sent workspace=${workspaceId} job=${result.job_id}`);
        }
      })
      .catch((err) => {
        logger?.warn?.(
          `[fold-notify] failed workspace=${workspaceId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  function resetDebounce(batch: PendingBatch): void {
    clearTimeout(batch.debounceTimer);
    batch.debounceTimer = setTimeout(() => flush(batch.workspaceId), DEBOUNCE_MS);
  }

  async function resolveLocalPath(workspaceId: string): Promise<string | null> {
    try {
      const ws = await workspaceGet(workspaceId);
      return ws?.localPath ?? null;
    } catch {
      return null;
    }
  }

  function toRelativePath(absolutePath: string, workspaceRoot: string): string {
    return nodePath.relative(workspaceRoot, absolutePath).replace(/\\/g, "/");
  }

  return {
    /**
     * Record a file change event. The absolutePath is the full filesystem path.
     * The workspaceId and workspaceLocalPath identify which workspace owns the file.
     */
    recordChange(
      workspaceId: string,
      workspaceLocalPath: string,
      absolutePath: string,
      eventType: "rename" | "change",
    ): void {
      const relativePath = toRelativePath(absolutePath, workspaceLocalPath);
      if (!relativePath || relativePath.startsWith("..")) return;
      // Never send job data to Fold -- it should not be indexed
      if (relativePath.startsWith("jobs/") || relativePath === "jobs") return;

      let batch = batches.get(workspaceId);
      if (!batch) {
        batch = {
          workspaceId,
          localPath: workspaceLocalPath,
          changed: new Set(),
          removed: new Set(),
          firstChangeAt: Date.now(),
          debounceTimer: setTimeout(() => flush(workspaceId), DEBOUNCE_MS),
          maxWaitTimer: setTimeout(() => flush(workspaceId), MAX_WAIT_MS),
        };
        batches.set(workspaceId, batch);
      } else {
        resetDebounce(batch);
      }

      // fs.watch 'rename' can mean create or delete; we can't distinguish
      // without a stat call. Record as changed -- Fold handles missing files.
      batch.changed.add(relativePath);

      // Check flush threshold
      if (batch.changed.size + batch.removed.size >= MAX_FILES) {
        flush(workspaceId);
      }
    },

    /**
     * Record a file removal. Use when the event source knows the file was deleted.
     */
    recordRemoval(
      workspaceId: string,
      workspaceLocalPath: string,
      absolutePath: string,
    ): void {
      const relativePath = toRelativePath(absolutePath, workspaceLocalPath);
      if (!relativePath || relativePath.startsWith("..")) return;
      if (relativePath.startsWith("jobs/") || relativePath === "jobs") return;

      let batch = batches.get(workspaceId);
      if (!batch) {
        batch = {
          workspaceId,
          localPath: workspaceLocalPath,
          changed: new Set(),
          removed: new Set(),
          firstChangeAt: Date.now(),
          debounceTimer: setTimeout(() => flush(workspaceId), DEBOUNCE_MS),
          maxWaitTimer: setTimeout(() => flush(workspaceId), MAX_WAIT_MS),
        };
        batches.set(workspaceId, batch);
      } else {
        resetDebounce(batch);
      }

      batch.changed.delete(relativePath);
      batch.removed.add(relativePath);

      if (batch.changed.size + batch.removed.size >= MAX_FILES) {
        flush(workspaceId);
      }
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
      };
    },

    stop(): void {
      for (const batch of batches.values()) {
        clearTimeout(batch.debounceTimer);
        clearTimeout(batch.maxWaitTimer);
      }
      batches.clear();
    },
  };
}

export type FoldChangeNotifier = ReturnType<typeof createFoldChangeNotifier>;
