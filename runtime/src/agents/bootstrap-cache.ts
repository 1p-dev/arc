import {
  createExpiringMapCache,
  resolveCacheTtlMs,
  type ExpiringMapCache,
} from "../config/cache-utils.js";
import { loadWorkspaceBootstrapFiles, type WorkspaceBootstrapFile } from "./workspace.js";

// Retention fix (planning/gateway-memory-retention): this snapshot used to be
// a bare module Map keyed by sessionKey with rollover-only eviction. One-shot
// session keys (subagent spawns and similar) never roll over, so every spawn
// pinned a full copy of AGENTS.md and friends for the life of the process --
// 549 live AGENTS.md copies on the measured tenant. Two changes close that:
//
//   1. File contents are interned per path, so however many sessions snapshot
//      an unchanged file, the heap carries one string and each extra session
//      costs pointers.
//   2. The snapshot map is TTL-bounded, with the window slid on access so
//      session activity owns the entry. A session idle past the TTL re-reads
//      from disk on its next turn -- the same view it would get after a
//      gateway restart, which already drops this in-memory map.
//
// Rollover and reset clears are unchanged.

const DEFAULT_BOOTSTRAP_SNAPSHOT_TTL_MS = 60 * 60 * 1000; // 1 hour
const MIN_BOOTSTRAP_SNAPSHOT_PRUNE_INTERVAL_MS = 60_000;
const MAX_BOOTSTRAP_SNAPSHOT_PRUNE_INTERVAL_MS = 10 * 60_000;

function getBootstrapSnapshotTtlMs(): number {
  return resolveCacheTtlMs({
    envValue: process.env.OPENCLAW_BOOTSTRAP_SNAPSHOT_TTL_MS,
    defaultTtlMs: DEFAULT_BOOTSTRAP_SNAPSHOT_TTL_MS,
  });
}

function resolveBootstrapSnapshotPruneInterval(ttlMs: number): number {
  return Math.min(
    Math.max(ttlMs, MIN_BOOTSTRAP_SNAPSHOT_PRUNE_INTERVAL_MS),
    MAX_BOOTSTRAP_SNAPSHOT_PRUNE_INTERVAL_MS,
  );
}

/**
 * Latest content per bootstrap file path. Sharing is by value comparison, so
 * a changed file simply replaces the pooled entry; older versions stay alive
 * only while a live session snapshot still references them. Bounded by the
 * number of distinct bootstrap file paths on the instance.
 */
const internedFileContentByPath = new Map<string, string>();

function internBootstrapFileContents(files: WorkspaceBootstrapFile[]): WorkspaceBootstrapFile[] {
  for (const file of files) {
    if (typeof file.content !== "string" || file.content.length === 0) {
      continue;
    }
    const pooled = internedFileContentByPath.get(file.path);
    if (pooled !== undefined && pooled === file.content) {
      // Same bytes as the pooled copy: drop the fresh duplicate.
      file.content = pooled;
    } else {
      internedFileContentByPath.set(file.path, file.content);
    }
  }
  return files;
}

export type BootstrapSnapshotCache = ExpiringMapCache<string, WorkspaceBootstrapFile[]>;

/** Exported for tests; production uses the module-level singleton below. */
export function createBootstrapSnapshotCache(options?: {
  clock?: () => number;
  ttlMs?: number | (() => number);
}): BootstrapSnapshotCache {
  const getTtlMs = () =>
    typeof options?.ttlMs === "function"
      ? options.ttlMs()
      : (options?.ttlMs ?? getBootstrapSnapshotTtlMs());
  return createExpiringMapCache<string, WorkspaceBootstrapFile[]>({
    ttlMs: getTtlMs,
    pruneIntervalMs: resolveBootstrapSnapshotPruneInterval,
    clock: options?.clock,
  });
}

const snapshotCache = createBootstrapSnapshotCache();

async function getOrLoadBootstrapFilesInto(
  cache: BootstrapSnapshotCache,
  params: {
    workspaceDir: string;
    sessionKey: string;
  },
): Promise<WorkspaceBootstrapFile[]> {
  const existing = cache.get(params.sessionKey);
  if (existing) {
    // Slide the TTL window: session activity owns the entry.
    cache.set(params.sessionKey, existing);
    return [...existing];
  }

  const files = internBootstrapFileContents(
    await loadWorkspaceBootstrapFiles(params.workspaceDir),
  );
  cache.set(params.sessionKey, files);
  // Hand out a copy so a hook that mutates the array in place cannot grow or
  // poison the cached snapshot (the file objects themselves stay shared).
  return [...files];
}

export async function getOrLoadBootstrapFiles(params: {
  workspaceDir: string;
  sessionKey: string;
}): Promise<WorkspaceBootstrapFile[]> {
  return await getOrLoadBootstrapFilesInto(snapshotCache, params);
}

export function clearBootstrapSnapshot(sessionKey: string): void {
  snapshotCache.delete(sessionKey);
}

export function clearBootstrapSnapshotOnSessionRollover(params: {
  sessionKey?: string;
  previousSessionId?: string;
}): void {
  if (!params.sessionKey || !params.previousSessionId) {
    return;
  }

  clearBootstrapSnapshot(params.sessionKey);
}

export function clearAllBootstrapSnapshots(): void {
  snapshotCache.clear();
  internedFileContentByPath.clear();
}

export const __testing = {
  getOrLoadBootstrapFilesInto,
  internedContentPoolSize: () => internedFileContentByPath.size,
  snapshotCacheSize: () => snapshotCache.size(),
};
