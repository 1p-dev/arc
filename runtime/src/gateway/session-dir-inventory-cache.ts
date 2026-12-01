/**
 * Per-directory transcript inventory cache shared by `chat-trash-proof.ts`,
 * `session-utils.fs.ts` and `infra/session-cost-usage.ts`.
 *
 * A busy agent's `sessions/` directory holds thousands of transcripts (6,511 on
 * mai's `main` agent). Appending messages to an existing transcript does not
 * move the directory's mtime, so caching the indexed file names keyed by the
 * directory's `(dev, ino, mtimeMs, ctimeMs)` eliminates repeated full
 * `readdirSync` scans on delete, restore, proof verification and usage lookup.
 *
 * Mutations made by this process (`archiveFileOnDisk`, restore, purge) update
 * the cached entry write-through ONLY when the pre-mutation directory stat
 * already matched the cache, then re-stamp with the post-mutation directory
 * stat. Any external file addition, rename or deletion moves the directory's
 * `(dev, ino, mtimeMs, ctimeMs)` and forces a fresh `readdirSync`.
 */

import fs from "node:fs";
import path from "node:path";
import { parseSessionArchiveTimestamp, parseUsageCountedSessionIdFromFileName } from "../config/sessions/artifacts.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const RACY_WINDOW_MS = 2_000;
const MAX_CACHED_DIRS = 256;

export type SessionDirEntryKind = "file" | "symlink";

export interface SessionDirInventory {
  readonly directory: string;
  readonly entryKind: ReadonlyMap<string, SessionDirEntryKind>;
  readonly namesBySessionId: ReadonlyMap<string, readonly string[]>;
  readonly namesByCandidateBase: ReadonlyMap<string, readonly string[]>;
  readonly resetNamesByTimestamp: ReadonlyMap<number, readonly string[]>;
  readonly fromCache: boolean;
  readonly indexedCount: number;
}

interface MutableDirEntry {
  directory: string;
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  readAt: number;
  writeThroughTrusted: boolean;
  entryKind: Map<string, SessionDirEntryKind>;
  namesBySessionId: Map<string, string[]>;
  namesByCandidateBase: Map<string, string[]>;
  resetNamesByTimestamp: Map<number, string[]>;
}

interface SessionDirCacheState {
  dirs: Map<string, MutableDirEntry>;
  counters: {
    dirReads: number;
    cacheHits: number;
    writeThroughs: number;
  };
}

const CACHE_KEY = Symbol.for("player-one.gateway.session-dir-inventory-cache");

const state = resolveGlobalSingleton<SessionDirCacheState>(CACHE_KEY, () => ({
  dirs: new Map(),
  counters: {
    dirReads: 0,
    cacheHits: 0,
    writeThroughs: 0,
  },
}));

/** Filesystem work counters for tests and probes. */
export const sessionDirInventoryCacheCounters = state.counters;

export function resetSessionDirInventoryCacheForTests(): void {
  state.dirs.clear();
  state.counters.dirReads = 0;
  state.counters.cacheHits = 0;
  state.counters.writeThroughs = 0;
}

function compareNames(left: string, right: string): number {
  return left.localeCompare(right);
}

function candidateBaseForName(name: string): string {
  const deletedIndex = name.indexOf(".deleted.");
  const resetIndex = name.indexOf(".reset.");
  const archiveMarker =
    deletedIndex > 0 && resetIndex > 0
      ? Math.min(deletedIndex, resetIndex)
      : deletedIndex > 0
        ? deletedIndex
        : resetIndex;
  return archiveMarker > 0 ? name.slice(0, archiveMarker) : name;
}

function addSortedName<K>(map: Map<K, string[]>, key: K, name: string, resort: boolean, dedupe: boolean): void {
  const existing = map.get(key);
  if (!existing) {
    map.set(key, [name]);
    return;
  }
  if (!dedupe || !existing.includes(name)) {
    existing.push(name);
    if (resort) {
      existing.sort(compareNames);
    }
  }
}

function removeName<K>(map: Map<K, string[]>, key: K, name: string): void {
  const existing = map.get(key);
  if (!existing) {
    return;
  }
  const index = existing.indexOf(name);
  if (index === -1) {
    return;
  }
  existing.splice(index, 1);
  if (existing.length === 0) {
    map.delete(key);
  }
}

function indexName(
  entry: MutableDirEntry,
  name: string,
  kind: SessionDirEntryKind,
  resort: boolean,
  dedupe: boolean,
): void {
  entry.entryKind.set(name, kind);
  const sessionId = parseUsageCountedSessionIdFromFileName(name);
  if (sessionId) {
    addSortedName(entry.namesBySessionId, sessionId, name, resort, dedupe);
  }
  addSortedName(entry.namesByCandidateBase, candidateBaseForName(name), name, resort, dedupe);
  const resetTs = parseSessionArchiveTimestamp(name, "reset");
  if (resetTs !== null) {
    addSortedName(entry.resetNamesByTimestamp, resetTs, name, resort, dedupe);
  }
}

function unindexName(entry: MutableDirEntry, name: string): void {
  if (!entry.entryKind.delete(name)) {
    return;
  }
  const sessionId = parseUsageCountedSessionIdFromFileName(name);
  if (sessionId) {
    removeName(entry.namesBySessionId, sessionId, name);
  }
  removeName(entry.namesByCandidateBase, candidateBaseForName(name), name);
  const resetTs = parseSessionArchiveTimestamp(name, "reset");
  if (resetTs !== null) {
    removeName(entry.resetNamesByTimestamp, resetTs, name);
  }
}

function matchesDirStat(entry: MutableDirEntry, stat: fs.Stats): boolean {
  if (
    entry.dev !== stat.dev ||
    entry.ino !== stat.ino ||
    entry.mtimeMs !== stat.mtimeMs ||
    entry.ctimeMs !== stat.ctimeMs
  ) {
    return false;
  }
  if (entry.writeThroughTrusted) {
    return true;
  }
  return entry.readAt - stat.mtimeMs >= RACY_WINDOW_MS;
}

function lruGet(key: string): MutableDirEntry | undefined {
  const value = state.dirs.get(key);
  if (value) {
    state.dirs.delete(key);
    state.dirs.set(key, value);
  }
  return value;
}

function lruSet(key: string, entry: MutableDirEntry): void {
  state.dirs.delete(key);
  state.dirs.set(key, entry);
  while (state.dirs.size > MAX_CACHED_DIRS) {
    const oldest = state.dirs.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    state.dirs.delete(oldest);
  }
}

/**
 * Read (or reuse) the indexed inventory for `directory`.
 * Throws whatever OS error `statSync`/`readdirSync` raises (e.g. ENOENT, EACCES)
 * so callers keep their exact error-handling semantics.
 */
export function getSessionDirInventory(directoryValue: string): SessionDirInventory {
  const directory = path.resolve(directoryValue);
  const dirStat = fs.statSync(directory);
  const cached = lruGet(directory);
  if (cached && matchesDirStat(cached, dirStat)) {
    state.counters.cacheHits += 1;
    return {
      directory,
      entryKind: cached.entryKind,
      namesBySessionId: cached.namesBySessionId,
      namesByCandidateBase: cached.namesByCandidateBase,
      resetNamesByTimestamp: cached.resetNamesByTimestamp,
      fromCache: true,
      indexedCount: cached.entryKind.size,
    };
  }

  state.counters.dirReads += 1;
  const dirents = fs.readdirSync(directory, { withFileTypes: true });
  const entry: MutableDirEntry = {
    directory,
    dev: dirStat.dev,
    ino: dirStat.ino,
    mtimeMs: dirStat.mtimeMs,
    ctimeMs: dirStat.ctimeMs,
    readAt: Date.now(),
    writeThroughTrusted: false,
    entryKind: new Map(),
    namesBySessionId: new Map(),
    namesByCandidateBase: new Map(),
    resetNamesByTimestamp: new Map(),
  };
  for (const dirent of dirents) {
    if (dirent.isFile()) {
      indexName(entry, dirent.name, "file", false, false);
    } else if (dirent.isSymbolicLink()) {
      indexName(entry, dirent.name, "symlink", false, false);
    }
  }
  for (const list of entry.namesBySessionId.values()) {
    if (list.length > 1) {
      list.sort(compareNames);
    }
  }
  for (const list of entry.namesByCandidateBase.values()) {
    if (list.length > 1) {
      list.sort(compareNames);
    }
  }
  for (const list of entry.resetNamesByTimestamp.values()) {
    if (list.length > 1) {
      list.sort(compareNames);
    }
  }
  lruSet(directory, entry);
  return {
    directory,
    entryKind: entry.entryKind,
    namesBySessionId: entry.namesBySessionId,
    namesByCandidateBase: entry.namesByCandidateBase,
    resetNamesByTimestamp: entry.resetNamesByTimestamp,
    fromCache: false,
    indexedCount: entry.entryKind.size,
  };
}

export interface SessionDirMutationHandle {
  directory: string;
  entry: MutableDirEntry;
}

/**
 * Snapshot whether `directory` is currently cached and matches disk BEFORE our
 * own rename/unlink/link mutation. Pair with `commitSessionDirMutation` right
 * after the filesystem mutation succeeds.
 */
export function beginSessionDirMutation(directoryValue: string): SessionDirMutationHandle | null {
  const directory = path.resolve(directoryValue);
  const cached = state.dirs.get(directory);
  if (!cached) {
    return null;
  }
  try {
    const preStat = fs.statSync(directory);
    if (!matchesDirStat(cached, preStat)) {
      state.dirs.delete(directory);
      return null;
    }
    return { directory, entry: cached };
  } catch {
    state.dirs.delete(directory);
    return null;
  }
}

/**
 * Apply our own directory mutation write-through and re-stamp with the live
 * post-mutation stat. If the entry was evicted or post-stat fails, drops the
 * cache entry so the next read rescans from disk.
 */
export function commitSessionDirMutation(
  handle: SessionDirMutationHandle | null,
  changes: {
    removed?: readonly string[];
    added?: ReadonlyArray<{ name: string; kind: SessionDirEntryKind }>;
  },
): void {
  if (!handle) {
    return;
  }
  const current = state.dirs.get(handle.directory);
  if (current !== handle.entry) {
    return;
  }
  try {
    const postStat = fs.statSync(handle.directory);
    if (postStat.dev !== current.dev || postStat.ino !== current.ino) {
      state.dirs.delete(handle.directory);
      return;
    }
    for (const name of changes.removed ?? []) {
      unindexName(current, name);
    }
    for (const item of changes.added ?? []) {
      indexName(current, item.name, item.kind, true, true);
    }
    current.mtimeMs = postStat.mtimeMs;
    current.ctimeMs = postStat.ctimeMs;
    current.readAt = Date.now();
    current.writeThroughTrusted = true;
    state.counters.writeThroughs += 1;
  } catch {
    state.dirs.delete(handle.directory);
  }
}

export function invalidateSessionDirInventory(directoryValue: string): void {
  state.dirs.delete(path.resolve(directoryValue));
}
