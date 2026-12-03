import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { DirWatcherBackend, DirWatcherCatchupInfo } from "./native-dir-watcher.js";
import type { WatcherInotifyQueueLimitWarning, WorkspaceWatcherStats } from "./workspace-watcher.js";

export type { WatcherInotifyQueueLimitWarning };

/**
 * Compact, O(1) watcher status surfaced on `HealthSummary` (`health` RPC).
 *
 * Kept in a zero-dependency module (type-only imports from `workspace-watcher`
 * and `native-dir-watcher`) so `commands/health.ts` never pulls chokidar,
 * `@parcel/watcher`, or the search indexer into CLI startup.
 */
export type WatcherHealthSummary = {
  backend: DirWatcherBackend | "mixed";
  degraded: boolean;
  watcherCount: number;
  workspaceCount: number;
  overflowCount: number;
  fallbackReasons?: string[];
  catchup?: Array<{ root: string } & DirWatcherCatchupInfo>;
  inotifyQueueLimitLow?: WatcherInotifyQueueLimitWarning;
};

const EVENTS_BOOT_STATE_KEY = Symbol.for("player-one.events.plugin-boot");

type MinimalEventsBootState = {
  watcherInstance?: { stats: () => WorkspaceWatcherStats } | null;
};

/** Project raw `WorkspaceWatcherStats` into the compact health summary. */
export function buildWatcherHealthSummary(stats: WorkspaceWatcherStats | null): WatcherHealthSummary | undefined {
  if (!stats) {
    return undefined;
  }
  return {
    backend: stats.backend ?? "parcel-watcher",
    degraded: stats.degraded ?? false,
    watcherCount: stats.watcherCount,
    workspaceCount: stats.workspaceCount,
    overflowCount: stats.overflowCount ?? 0,
    ...(stats.fallbackReasons && stats.fallbackReasons.length > 0 ? { fallbackReasons: stats.fallbackReasons } : {}),
    ...(stats.catchup && stats.catchup.length > 0 ? { catchup: stats.catchup } : {}),
    ...(stats.inotifyQueueLimitLow ? { inotifyQueueLimitLow: stats.inotifyQueueLimitLow } : {}),
  };
}

/**
 * O(1) read of the active workspace watcher's health state. Returns
 * `undefined` when the workspace watcher has not been initialized in this
 * process (e.g. CLI or isolated unit tests).
 */
export function readWorkspaceWatcherHealth(): WatcherHealthSummary | undefined {
  const state = resolveGlobalSingleton<MinimalEventsBootState>(EVENTS_BOOT_STATE_KEY, () => ({
    watcherInstance: null,
  }));
  const stats = state.watcherInstance?.stats() ?? null;
  return buildWatcherHealthSummary(stats);
}
