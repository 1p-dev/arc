// Stat-validated file content cache for per-turn prompt-build reads.
//
// The prompt builder re-reads force-loaded SKILL.md files and workspace
// bootstrap files (AGENTS.md, ROLE.md, ...) on every turn so that edits take
// effect immediately. That property must survive: this cache validates the
// stored content against the file's mtime + size on EVERY read (an fs.stat
// instead of a full read), so any write invalidates on the next turn and
// there is no flush to coordinate and no staleness window. Same pattern as
// the player-one-side caches from the turn-timing work -- see
// engram/inbox/2026-06-10-turn-timing-and-hot-path-perf.md.
//
// Bounds: a single Map capped at MAX_ENTRIES, FIFO-evicted. Force-loaded
// skills + bootstrap files are a few dozen small files, so the cap exists
// only as a leak guard. Stored on globalThis because the plugin entry is
// evaluated more than once per process (hook ctx vs runtime ctx).

import fs from "node:fs/promises";

type FileCacheEntry = {
  mtimeMs: number;
  size: number;
  content: string;
};

const MAX_ENTRIES = 256;

function getCache(): Map<string, FileCacheEntry> {
  const g = globalThis as Record<string, unknown>;
  let m = g.__playerOnePromptFileCache as Map<string, FileCacheEntry> | undefined;
  if (!m) {
    m = new Map();
    g.__playerOnePromptFileCache = m;
  }
  return m;
}

/**
 * Read a UTF-8 file through the stat-validated cache. Returns null when the
 * file is missing or unreadable (matching the try/catch-and-skip semantics
 * of the call sites this replaces).
 */
export async function readFileCached(filePath: string): Promise<string | null> {
  const cache = getCache();
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    cache.delete(filePath);
    return null;
  }
  const cached = cache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.content;
  }
  try {
    const content = await fs.readFile(filePath, "utf-8");
    if (!cache.has(filePath) && cache.size >= MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) {
        cache.delete(oldest);
      }
    }
    cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, content });
    return content;
  } catch {
    cache.delete(filePath);
    return null;
  }
}
