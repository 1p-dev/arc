import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { DirWatcherBackend, DirWatcherCatchupInfo } from "./native-dir-watcher.js";
import type {
  WatcherInotifyQueueLimitWarning,
  WatchIgnoreOverlap,
  WorkspaceWatcherStats,
} from "./workspace-watcher.js";

export type { WatcherInotifyQueueLimitWarning };

/**
 * Compact O(1) summary of active `workspaces.watchIgnore` rules and any
 * workspace / Fold / Memory Space roots covered by them.
 */
export type WatcherIgnoreHealthSummary = {
  patterns: string[];
  overlaps: WatchIgnoreOverlap[];
};

/**
 * Compact O(1) watch-budget status surfaced on `WatcherHealthSummary` for
 * chokidar-backed watch roots (`T-1202-watcher-budget-full-silently-unwatched`).
 */
export type WatcherBudgetHealthSummary = {
  exhausted: boolean;
  entries: number;
  maxEntries: number;
  refused: number;
  pendingReadmit: number;
  readmitOverflow: number;
};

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
  budget?: WatcherBudgetHealthSummary;
  inotifyQueueLimitLow?: WatcherInotifyQueueLimitWarning;
  ignore?: WatcherIgnoreHealthSummary;
};

const EVENTS_BOOT_STATE_KEY = Symbol.for("player-one.events.plugin-boot");

type MinimalEventsBootState = {
  watcherInstance?: { stats: () => WorkspaceWatcherStats } | null;
};

function buildWatcherBudgetSummary(stats: WorkspaceWatcherStats): WatcherBudgetHealthSummary | undefined {
  const hasBudget =
    stats.budgetExhausted !== undefined ||
    stats.maxEntries !== undefined ||
    stats.pendingReadmit !== undefined ||
    stats.readmitOverflow !== undefined;
  if (!hasBudget) {
    return undefined;
  }
  const entries = stats.entries ?? stats.roots.reduce((sum, r) => sum + (r.entries ?? 0), 0);
  const maxEntries = stats.maxEntries ?? 0;
  const refused = stats.refused ?? stats.roots.reduce((sum, r) => sum + (r.refused ?? 0), 0);
  const pendingReadmit = stats.pendingReadmit ?? 0;
  const readmitOverflow = stats.readmitOverflow ?? 0;
  const exhausted =
    stats.budgetExhausted ?? ((maxEntries > 0 && entries >= maxEntries) || pendingReadmit > 0 || readmitOverflow > 0);
  return { exhausted, entries, maxEntries, refused, pendingReadmit, readmitOverflow };
}

function buildWatcherIgnoreSummary(stats: WorkspaceWatcherStats): WatcherIgnoreHealthSummary | undefined {
  const info = stats.watchIgnore;
  if (!info || info.patterns.length === 0) {
    return undefined;
  }
  return {
    patterns: [...info.patterns],
    overlaps: info.overlaps.map((o) => ({ ...o })),
  };
}

/** Project raw `WorkspaceWatcherStats` into the compact health summary. */
export function buildWatcherHealthSummary(stats: WorkspaceWatcherStats | null): WatcherHealthSummary | undefined {
  if (!stats) {
    return undefined;
  }
  const budget = buildWatcherBudgetSummary(stats);
  const ignore = buildWatcherIgnoreSummary(stats);
  return {
    backend: stats.backend ?? "parcel-watcher",
    degraded: (stats.degraded ?? false) || (budget?.exhausted ?? false),
    watcherCount: stats.watcherCount,
    workspaceCount: stats.workspaceCount,
    overflowCount: stats.overflowCount ?? 0,
    ...(stats.fallbackReasons && stats.fallbackReasons.length > 0 ? { fallbackReasons: stats.fallbackReasons } : {}),
    ...(stats.catchup && stats.catchup.length > 0 ? { catchup: stats.catchup } : {}),
    ...(budget ? { budget } : {}),
    ...(stats.inotifyQueueLimitLow ? { inotifyQueueLimitLow: stats.inotifyQueueLimitLow } : {}),
    ...(ignore ? { ignore } : {}),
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
