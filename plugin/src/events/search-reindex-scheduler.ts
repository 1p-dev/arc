import * as fs from "node:fs";
import type { PluginLogger } from "openclaw/plugin-sdk";
import { subscribeDomainEvents } from "./bus.js";
import { emitWorkspaceFilesUpdated } from "./publishers.js";
import { triggerSearchIndexerFullReindex } from "./search-indexer.js";
import { workspaceGet, workspaceList } from "../tools/workspace-manager.js";

const REINDEX_INTERVAL_MS = 10 * 60 * 1000;
const DEBOUNCE_MS = 3000;

export function startSearchReindexScheduler(logger?: PluginLogger): { stop: () => void } {
  const watchers = new Map<string, fs.FSWatcher>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function scheduleDebounce(workspaceId: string): void {
    const existing = debounceTimers.get(workspaceId);
    if (existing) clearTimeout(existing);
    debounceTimers.set(
      workspaceId,
      setTimeout(() => {
        debounceTimers.delete(workspaceId);
        logger?.info?.(`[search-reindex] fs change detected workspace=${workspaceId}`);
        emitWorkspaceFilesUpdated(workspaceId, { action: "fs_change", origin: "watcher" });
      }, DEBOUNCE_MS),
    );
  }

  function addWatcher(workspaceId: string, localPath: string): void {
    if (watchers.has(workspaceId)) return;
    if (!localPath || !fs.existsSync(localPath)) return;

    try {
      const watcher = fs.watch(localPath, { recursive: true }, () => {
        scheduleDebounce(workspaceId);
      });
      watcher.on("error", (err) => {
        logger?.warn?.(`[search-reindex] watcher error workspace=${workspaceId}: ${err.message}`);
        removeWatcher(workspaceId);
      });
      watchers.set(workspaceId, watcher);
      logger?.info?.(`[search-reindex] watching workspace=${workspaceId} path=${localPath}`);
    } catch (err) {
      logger?.warn?.(
        `[search-reindex] failed to watch workspace=${workspaceId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function removeWatcher(workspaceId: string): void {
    const watcher = watchers.get(workspaceId);
    if (!watcher) return;
    try {
      watcher.close();
    } catch {
      // ignore close errors
    }
    watchers.delete(workspaceId);

    const timer = debounceTimers.get(workspaceId);
    if (timer) {
      clearTimeout(timer);
      debounceTimers.delete(workspaceId);
    }
  }

  // Periodic full reindex
  const reindexTimer = setInterval(() => {
    logger?.info?.("[search-reindex] starting periodic full reindex");
    triggerSearchIndexerFullReindex()
      .then((result) => {
        if (result.ok) {
          logger?.info?.(
            `[search-reindex] periodic reindex completed runId=${result.runId} indexed=${result.indexed} deleted=${result.deleted}`,
          );
        } else {
          logger?.warn?.(`[search-reindex] periodic reindex failed: ${result.error}`);
        }
      })
      .catch((err) => {
        logger?.warn?.(
          `[search-reindex] periodic reindex error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }, REINDEX_INTERVAL_MS);

  // Watch for workspace lifecycle events
  const unsubscribe = subscribeDomainEvents((event) => {
    if (event.type === "workspace.updated" && event.workspaceId) {
      const id = event.workspaceId;
      if (!watchers.has(id)) {
        workspaceGet(id)
          .then((ws) => {
            if (ws?.localPath) addWatcher(id, ws.localPath);
          })
          .catch(() => undefined);
      }
    }
    if (event.type === "workspace.deleted" && event.workspaceId) {
      removeWatcher(event.workspaceId);
    }
  });

  // Set up initial watchers for all existing workspaces
  workspaceList()
    .then((workspaces) => {
      let count = 0;
      for (const ws of workspaces) {
        if (ws.localPath && fs.existsSync(ws.localPath)) {
          addWatcher(ws.id, ws.localPath);
          count++;
        }
      }
      logger?.info?.(`[search-reindex] scheduler started: ${count} workspace watchers, reindex every ${REINDEX_INTERVAL_MS / 1000}s`);
    })
    .catch((err) => {
      logger?.warn?.(
        `[search-reindex] failed to list workspaces for watchers: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

  return {
    stop() {
      clearInterval(reindexTimer);
      unsubscribe();
      for (const [id] of watchers) {
        removeWatcher(id);
      }
      for (const timer of debounceTimers.values()) {
        clearTimeout(timer);
      }
      debounceTimers.clear();
    },
  };
}
