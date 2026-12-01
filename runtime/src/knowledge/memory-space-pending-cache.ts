/**
 * Descriptor-validated mtime/ctime caches for the Engram Memory Space
 * pending-work scan (`memory-space-pending-work.ts`).
 *
 * Every cache hit is validated against the live `fstat` of an entry opened
 * through the descriptor-relative safe walk (`O_NOFOLLOW | O_NONBLOCK`, and
 * `O_DIRECTORY` for folders), so hostile swaps (symlinks, sockets, FIFOs,
 * chmod 000, outside mounts) still fail immediately with the exact refusal
 * codes. Watcher events are never trusted as the source of truth: a folder's
 * `(dev, ino, mtimeMs, ctimeMs)` from its open descriptor decides whether it
 * must be listed again.
 */

import type { Stats } from "node:fs";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** Git's "racily clean" window: entries read this close to their mtime/ctime are re-read once. */
const PENDING_CACHE_RACY_WINDOW_MS = 2_000;
const MAX_CACHED_INBOXES = 512;
const MAX_CACHED_MANIFESTS = 512;
const MAX_CACHED_ZONES = 512;
const MAX_CACHED_SAFE_FILES = 512;
/** Cap cached raw text files (contracts/settings are a few KiB; larger blobs skip the text cache). */
export const MAX_CACHED_SAFE_FILE_BYTES = 64 * 1024;

export type DirStamp = {
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  readAt: number;
};

export type FileStamp = DirStamp & {
  size: number;
};

export type CachedEmptyInbox = DirStamp & {
  empty: true;
};

export type CachedOrganizedManifest = FileStamp & {
  stamp: string;
  strings: ReadonlySet<string>;
};

export type CachedZoneSubdir = {
  name: string;
  rel: string;
  memoryRelative: string;
};

export type CachedZoneDir = DirStamp & {
  hasFiles: boolean;
  manifestStamp: string;
  newFiles: string[];
  subdirs: CachedZoneSubdir[];
  capped: boolean;
};

export type CachedZoneTree = {
  dirs: Map<string, CachedZoneDir>;
};

export type CachedSafeFileText = FileStamp & {
  text: string;
};

interface PendingCacheState {
  inboxes: Map<string, CachedEmptyInbox>;
  manifests: Map<string, CachedOrganizedManifest>;
  zones: Map<string, CachedZoneTree>;
  safeFiles: Map<string, CachedSafeFileText>;
  counters: {
    inboxListings: number;
    inboxCacheHits: number;
    zoneDirListings: number;
    zoneDirCacheHits: number;
    manifestReads: number;
    manifestCacheHits: number;
    safeFileReads: number;
    safeFileCacheHits: number;
  };
}

const CACHE_KEY = Symbol.for("player-one.knowledge.memory-space-pending-cache");

const cacheState = resolveGlobalSingleton<PendingCacheState>(CACHE_KEY, () => ({
  inboxes: new Map(),
  manifests: new Map(),
  zones: new Map(),
  safeFiles: new Map(),
  counters: {
    inboxListings: 0,
    inboxCacheHits: 0,
    zoneDirListings: 0,
    zoneDirCacheHits: 0,
    manifestReads: 0,
    manifestCacheHits: 0,
    safeFileReads: 0,
    safeFileCacheHits: 0,
  },
}));

/** Disk-work counters for pending-work scan tests and probes. */
export const memorySpacePendingCacheCounters = cacheState.counters;

export function resetMemorySpacePendingCacheCountersForTests(): void {
  cacheState.counters.inboxListings = 0;
  cacheState.counters.inboxCacheHits = 0;
  cacheState.counters.zoneDirListings = 0;
  cacheState.counters.zoneDirCacheHits = 0;
  cacheState.counters.manifestReads = 0;
  cacheState.counters.manifestCacheHits = 0;
  cacheState.counters.safeFileReads = 0;
  cacheState.counters.safeFileCacheHits = 0;
}

export function resetMemorySpacePendingCacheForTests(): void {
  cacheState.inboxes.clear();
  cacheState.manifests.clear();
  cacheState.zones.clear();
  cacheState.safeFiles.clear();
  resetMemorySpacePendingCacheCountersForTests();
}

export function isRacyPendingStamp(readAt: number, stats: Pick<Stats, "mtimeMs" | "ctimeMs">): boolean {
  return readAt - Math.max(stats.mtimeMs, stats.ctimeMs) < PENDING_CACHE_RACY_WINDOW_MS;
}

export function matchesDirStamp(cached: DirStamp, stats: Stats): boolean {
  return (
    cached.dev === stats.dev &&
    cached.ino === stats.ino &&
    cached.mtimeMs === stats.mtimeMs &&
    cached.ctimeMs === stats.ctimeMs &&
    !isRacyPendingStamp(cached.readAt, stats)
  );
}

export function matchesFileStamp(cached: FileStamp, stats: Stats): boolean {
  return cached.size === stats.size && matchesDirStamp(cached, stats);
}

export function fileStampToken(stats: Stats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

function lruGet<V>(map: Map<string, V>, key: string): V | undefined {
  const value = map.get(key);
  if (value !== undefined) {
    map.delete(key);
    map.set(key, value);
  }
  return value;
}

function lruSet<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

export function getCachedEmptyInbox(key: string): CachedEmptyInbox | undefined {
  return lruGet(cacheState.inboxes, key);
}

export function setCachedEmptyInbox(key: string, stats: Stats, readAt: number): void {
  lruSet(
    cacheState.inboxes,
    key,
    {
      dev: stats.dev,
      ino: stats.ino,
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs,
      readAt,
      empty: true,
    },
    MAX_CACHED_INBOXES,
  );
}

export function deleteCachedEmptyInbox(key: string): void {
  cacheState.inboxes.delete(key);
}

export function getCachedOrganizedManifest(key: string): CachedOrganizedManifest | undefined {
  return lruGet(cacheState.manifests, key);
}

export function setCachedOrganizedManifest(
  key: string,
  stats: Stats,
  readAt: number,
  strings: ReadonlySet<string>,
): CachedOrganizedManifest {
  const entry: CachedOrganizedManifest = {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    readAt,
    stamp: fileStampToken(stats),
    strings,
  };
  lruSet(cacheState.manifests, key, entry, MAX_CACHED_MANIFESTS);
  return entry;
}

export function deleteCachedOrganizedManifest(key: string): void {
  cacheState.manifests.delete(key);
}

export function getCachedZoneTree(key: string): CachedZoneTree | undefined {
  return lruGet(cacheState.zones, key);
}

export function setCachedZoneTree(key: string, dirs: Map<string, CachedZoneDir>): void {
  lruSet(cacheState.zones, key, { dirs }, MAX_CACHED_ZONES);
}

export function deleteCachedZoneTree(key: string): void {
  cacheState.zones.delete(key);
}

export function getCachedSafeFileText(key: string): CachedSafeFileText | undefined {
  return lruGet(cacheState.safeFiles, key);
}

export function setCachedSafeFileText(key: string, stats: Stats, readAt: number, text: string): void {
  lruSet(
    cacheState.safeFiles,
    key,
    {
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs,
      readAt,
      text,
    },
    MAX_CACHED_SAFE_FILES,
  );
}

export function deleteCachedSafeFileText(key: string): void {
  cacheState.safeFiles.delete(key);
}
