import * as fs from "node:fs";
import * as nodePath from "node:path";
import type { PluginLogger } from "openclaw/plugin-sdk";
import { subscribeDomainEvents } from "./bus.js";
import { emitWorkspaceFilesUpdated } from "./publishers.js";
import { triggerSearchIndexerFullReindex } from "./search-indexer.js";
import { workspaceGet, workspaceList } from "../tools/workspace-manager.js";
import { resolveWorkspaceBase } from "../workspace.js";
import { createFoldChangeNotifier, type FoldChangeNotifier, type FoldChangeNotifierStats } from "./fold-change-notifier.js";

const REINDEX_INTERVAL_MS = 10 * 60 * 1000;
const DEBOUNCE_MS = 3000;
const SKIP_PREFIXES = ["/tmp", "/var/tmp"];

type WorkspaceEntry = { id: string; localPath: string; foldProjectId?: string };

function isSkipped(resolved: string): boolean {
  return SKIP_PREFIXES.some((p) => resolved === p || resolved.startsWith(p + nodePath.sep));
}

function matchWorkspace(changedPath: string, entries: WorkspaceEntry[]): WorkspaceEntry | null {
  let best: WorkspaceEntry | null = null;
  let bestLen = 0;
  for (const entry of entries) {
    if (changedPath.startsWith(entry.localPath + nodePath.sep) || changedPath === entry.localPath) {
      if (entry.localPath.length > bestLen) {
        best = entry;
        bestLen = entry.localPath.length;
      }
    }
  }
  return best;
}

export type ReindexSchedulerStats = {
  watcherCount: number;
  workspaceCount: number;
  roots: Array<{ root: string; workspaces: number }>;
  foldNotifier?: FoldChangeNotifierStats;
};

export function startSearchReindexScheduler(logger?: PluginLogger): { stop: () => void; stats: () => ReindexSchedulerStats } {
  const watchers = new Map<string, fs.FSWatcher>();
  const watcherEntries = new Map<string, WorkspaceEntry[]>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const workspaceBase = nodePath.resolve(resolveWorkspaceBase());
  const foldNotifier: FoldChangeNotifier = createFoldChangeNotifier(logger);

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

  function startWatcher(root: string, entries: WorkspaceEntry[]): void {
    if (watchers.has(root)) return;
    if (!fs.existsSync(root)) return;

    try {
      const watcher = fs.watch(root, { recursive: true }, (eventType: string, filename: string | null) => {
        if (!filename) return;
        const changed = nodePath.resolve(root, filename);
        const allEntries = watcherEntries.get(root);
        if (!allEntries) return;
        const ws = matchWorkspace(changed, allEntries);
        if (!ws) return;
        scheduleDebounce(ws.id);

        // Only notify Fold for workspaces that have a Fold project attached,
        // and skip changes inside jobs/ directories (job data should not be indexed).
        if (ws.foldProjectId) {
          const rel = nodePath.relative(ws.localPath, changed).replace(/\\/g, "/");
          if (!rel.startsWith("jobs/") && rel !== "jobs") {
            foldNotifier.recordChange(ws.id, ws.localPath, changed, eventType as "rename" | "change");
          }
        }
      });
      watcher.on("error", (err) => {
        logger?.warn?.(`[search-reindex] watcher error root=${root}: ${err.message}`);
      });
      watchers.set(root, watcher);
      watcherEntries.set(root, entries);
      logger?.info?.(`[search-reindex] watching root=${root} (${entries.length} workspaces)`);
    } catch (err) {
      logger?.warn?.(`[search-reindex] failed to watch root=${root}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function stopWatcher(root: string): void {
    const watcher = watchers.get(root);
    if (watcher) {
      try { watcher.close(); } catch { /* ignore */ }
      watchers.delete(root);
    }
    watcherEntries.delete(root);
  }

  function setupWatchers(workspaces: WorkspaceEntry[]): void {
    for (const root of [...watchers.keys()]) stopWatcher(root);

    const baseEntries: WorkspaceEntry[] = [];
    const customPaths: WorkspaceEntry[] = [];

    for (const ws of workspaces) {
      const resolved = nodePath.resolve(ws.localPath);
      if (isSkipped(resolved)) continue;
      const entry = { ...ws, localPath: resolved };

      if (resolved === workspaceBase || resolved.startsWith(workspaceBase + nodePath.sep)) {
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
        if (entry.localPath.startsWith(root + nodePath.sep)) {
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

  function addWorkspace(ws: WorkspaceEntry): void {
    const resolved = nodePath.resolve(ws.localPath);
    if (isSkipped(resolved)) return;
    const entry = { ...ws, localPath: resolved };

    // Check if any existing watcher already covers this path
    for (const [root, entries] of watcherEntries) {
      if (resolved === root || resolved.startsWith(root + nodePath.sep)) {
        entries.push(entry);
        return;
      }
    }

    // New individual watcher
    startWatcher(resolved, [entry]);
  }

  // -- Periodic full reindex ------------------------------------------------
  const reindexTimer = setInterval(() => {
    logger?.info?.("[search-reindex] starting periodic full reindex");
    triggerSearchIndexerFullReindex()
      .then((result) => {
        if (result.ok) {
          logger?.info?.(`[search-reindex] periodic reindex completed runId=${result.runId} indexed=${result.indexed} deleted=${result.deleted}`);
        } else {
          logger?.warn?.(`[search-reindex] periodic reindex failed: ${result.error}`);
        }
      })
      .catch((err) => {
        logger?.warn?.(`[search-reindex] periodic reindex error: ${err instanceof Error ? err.message : String(err)}`);
      });
  }, REINDEX_INTERVAL_MS);

  if (reindexTimer && typeof reindexTimer === "object" && "unref" in reindexTimer) {
    (reindexTimer as { unref: () => void }).unref();
  }

  // -- Domain event listener ------------------------------------------------
  const unsubscribe = subscribeDomainEvents((event) => {
    if (event.type === "workspace.updated" && event.workspaceId) {
      workspaceGet(event.workspaceId)
        .then((ws) => {
          if (ws?.localPath && ws.kind !== "files") {
            addWorkspace({ id: ws.id, localPath: ws.localPath, foldProjectId: ws.foldProjectId });
          }
        })
        .catch(() => undefined);
    }
  });

  // -- Initial setup --------------------------------------------------------
  workspaceList()
    .then((workspaces) => {
      const valid: WorkspaceEntry[] = [];
      for (const ws of workspaces) {
        // Skip agent config directories -- they don't need watching or indexing
        if (ws.kind === "files") continue;
        if (ws.localPath && fs.existsSync(ws.localPath)) {
          valid.push({ id: ws.id, localPath: ws.localPath, foldProjectId: ws.foldProjectId });
        }
      }
      setupWatchers(valid);
      logger?.info?.(`[search-reindex] scheduler started: ${watchers.size} watchers covering ${valid.length} workspaces, reindex every ${REINDEX_INTERVAL_MS / 1000}s`);
    })
    .catch((err) => {
      logger?.warn?.(`[search-reindex] failed to list workspaces: ${err instanceof Error ? err.message : String(err)}`);
    });

  return {
    stop() {
      clearInterval(reindexTimer);
      unsubscribe();
      foldNotifier.stop();
      for (const root of [...watchers.keys()]) stopWatcher(root);
      for (const timer of debounceTimers.values()) clearTimeout(timer);
      debounceTimers.clear();
    },
    stats() {
      let workspaceCount = 0;
      for (const entries of watcherEntries.values()) workspaceCount += entries.length;
      return {
        watcherCount: watchers.size,
        workspaceCount,
        roots: [...watcherEntries.entries()].map(([root, entries]) => ({
          root,
          workspaces: entries.length,
        })),
        foldNotifier: foldNotifier.stats(),
      };
    },
  };
}
