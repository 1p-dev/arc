/**
 * Walking one organize-once zone of a Memory Space for the files in it, for
 * the pending-work check (`memory-space-zone-pending.ts`).
 *
 * Where the platform allows it the zone is walked through open descriptors
 * (`memory-space-safe-open.ts`): each directory is opened from its parent's
 * descriptor without following a link, and listed through its own descriptor,
 * so a link swapped in for a directory at any moment of the walk is never
 * followed and no name from outside the Space is reported. A review probe that
 * swapped a zone subdirectory with a link to an outside directory in a loop,
 * from another process, got outside names from the path walk this replaces in
 * about 4% of walks (#13). Elsewhere the walk goes by path and rechecks what it
 * reports. That narrows the leak without closing it, since each recheck and
 * each listing resolves the path again: with the fallback forced, a review
 * probe exchanging memory/ with a link to an outside directory still got
 * outside names in 75 of 13,796 walks. Production runs on Linux.
 *
 * Each directory is read a batch at a time (`memory-space-directory-listing.ts`),
 * so the event loop turns between batches however many entries a zone holds,
 * and its files are handed one at a time to the caller, which can stop the
 * walk (`memory-space-zone-pending.ts` stops once it has as many new files as
 * one scan reports). A directory's own files are handed over before its
 * subdirectories are entered, so a level holds one open descriptor while the
 * levels below it are walked.
 */

import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { descriptorPath, descriptorWalkAvailable } from "./memory-space-descriptor-walk.js";
import { listDirectoryEntries, PENDING_ENTRIES_MAX } from "./memory-space-directory-listing.js";
import {
  deleteCachedZoneTree,
  getCachedZoneTree,
  matchesDirStamp,
  memorySpacePendingCacheCounters,
  setCachedZoneTree,
  type CachedZoneDir,
} from "./memory-space-pending-cache.js";
import { openListedDirectoryAsync, openSafeExistingAsync } from "./memory-space-safe-open.js";
import { isContainedPath, isMissingPathError, resolveSafeExistingPathAsync } from "./memory-space-safe-path.js";
import { normalizeZonePath } from "./memory-systems.js";

/**
 * Directories below a zone root the descriptor walk enters at most. Each level
 * holds one open descriptor while it is walked, and a path walk stopped at
 * PATH_MAX, which a descriptor path never reaches; deeper fails as a path walk
 * did, unreadable with `ENAMETOOLONG`.
 */
export const ZONE_WALK_MAX_DEPTH = 128;

export type ZoneTarget = {
  zone: string;
  /** The zone's directory as spelt under the memory root, never resolved. */
  lexicalRoot: string;
  unsafeCode: string;
  unreadableCode: string;
};

/** Takes one file the walk found, as a memory-root-relative path; false stops the walk there. */
export type ZoneFileVisitor = (memoryRelative: string) => boolean | Promise<boolean>;

type ZoneWalk = {
  systemRoot: string;
  anchorRoot?: string | null;
  target: ZoneTarget;
  ownsPath: (relativeToMemory: string) => boolean;
  signal: AbortSignal | undefined;
  visit: ZoneFileVisitor;
  stopped: boolean;
};

/** A subdirectory a listing named, entered once its parent's listing is done. */
type ListedDirectory = { name: string; rel: string; memoryRelative: string };

/** A configured zone as a directory under the memory root, refused when its spelling leaves it. */
export function zoneTarget(memRoot: string, zonePath: string): ZoneTarget {
  const zone = normalizeZonePath(zonePath);
  if (!zone) {
    throw new Error("engram_pending_zone_path_invalid");
  }
  const lexicalMemoryRoot = resolve(memRoot);
  const lexicalRoot = resolve(lexicalMemoryRoot, ...zone.split("/"));
  if (!isContainedPath(lexicalMemoryRoot, lexicalRoot)) {
    throw new Error(`engram_pending_zone_unsafe:${zone}`);
  }
  return {
    zone,
    lexicalRoot,
    unsafeCode: `engram_pending_zone_unsafe:${zone}`,
    unreadableCode: `engram_pending_zone_unreadable:${zone}`,
  };
}

function entryUnsafeCode(memoryRelative: string): string {
  return `engram_pending_zone_entry_unsafe:${memoryRelative}`;
}

/** A listing entry the walk looks at: not a dotfile (the manifest, `.git`), and this zone's own. */
function zoneChild(walk: ZoneWalk, rel: string, name: string): { rel: string; memoryRelative: string } | null {
  if (name.startsWith(".")) {
    return null;
  }
  const childRel = rel ? `${rel}/${name}` : name;
  const memoryRelative = `${walk.target.zone}/${childRel}`;
  return walk.ownsPath(memoryRelative) ? { rel: childRel, memoryRelative } : null;
}

/** Hands one file to the caller; false once the caller has stopped the walk. */
async function visitFile(walk: ZoneWalk, memoryRelative: string): Promise<boolean> {
  if (!(await walk.visit(memoryRelative))) {
    walk.stopped = true;
  }
  return !walk.stopped;
}

function tooDeep(target: ZoneTarget): Error {
  const cause = Object.assign(new Error(`more than ${ZONE_WALK_MAX_DEPTH} directories below the zone`), {
    code: "ENAMETOOLONG",
  });
  return new Error(target.unreadableCode, { cause });
}

/**
 * The walk through open descriptors (Linux). An entry listed as a directory is
 * opened as a directory from its parent's descriptor without following it
 * (`openListedDirectoryAsync`): a link in its place is refused, like a link the
 * listing showed, and a file, a socket or nothing in its place is skipped,
 * since it was renamed under the walk and what is there now is read on the
 * next scan.
 */
async function walkByDescriptor(walk: ZoneWalk, dirFd: number, rel: string, depth: number): Promise<void> {
  const subdirectories: ListedDirectory[] = [];
  for await (const entry of listDirectoryEntries(descriptorPath(dirFd), walk.target.unreadableCode)) {
    walk.signal?.throwIfAborted();
    const child = zoneChild(walk, rel, entry.name);
    if (!child) {
      continue;
    }
    if (entry.isFile()) {
      if (!(await visitFile(walk, child.memoryRelative))) {
        return;
      }
      continue;
    }
    if (!entry.isDirectory()) {
      throw new Error(entryUnsafeCode(child.memoryRelative));
    }
    subdirectories.push({ name: entry.name, ...child });
  }
  for (const subdirectory of subdirectories) {
    walk.signal?.throwIfAborted();
    if (depth >= ZONE_WALK_MAX_DEPTH) {
      throw tooDeep(walk.target);
    }
    const opened = await openListedDirectoryAsync(
      dirFd,
      subdirectory.name,
      entryUnsafeCode(subdirectory.memoryRelative),
      walk.target.unreadableCode,
    );
    if (!opened) {
      continue;
    }
    try {
      await walkByDescriptor(walk, opened.handle.fd, subdirectory.rel, depth + 1);
    } finally {
      await opened.handle.close();
    }
    if (walk.stopped) {
      return;
    }
  }
}

/**
 * A subdirectory its parent's listing named, checked again just before it is
 * read by path (the fallback walk), because `readdir` follows a link. A link in
 * its place is refused; a file or nothing in its place is skipped; a real path
 * outside the zone is refused.
 */
async function recheckListedDirectory(
  zoneRoot: string,
  listedPath: string,
  unsafeCode: string,
  unreadableCode: string,
): Promise<string | null> {
  let physical: string;
  try {
    const entry = await lstat(listedPath);
    if (entry.isSymbolicLink()) {
      throw new Error(unsafeCode);
    }
    if (!entry.isDirectory()) {
      return null;
    }
    physical = await realpath(listedPath);
  } catch (error) {
    if (isMissingPathError(error)) {
      return null;
    }
    if ((error as Error).message === unsafeCode) {
      throw error;
    }
    throw new Error(unreadableCode, { cause: error });
  }
  if (!isContainedPath(zoneRoot, physical)) {
    throw new Error(unsafeCode);
  }
  return physical;
}

/**
 * The walk by path, where there is no descriptor-relative open. A directory's
 * path can be swapped for a link between its recheck and its read, so a file
 * is reported only once its own path, walked again from the Space root
 * without following a link, still names a regular file inside the Space.
 */
async function walkByPath(walk: ZoneWalk, zoneRoot: string, dir: string, rel: string): Promise<void> {
  const subdirectories: ListedDirectory[] = [];
  for await (const entry of listDirectoryEntries(dir, walk.target.unreadableCode)) {
    walk.signal?.throwIfAborted();
    const child = zoneChild(walk, rel, entry.name);
    if (!child) {
      continue;
    }
    if (entry.isDirectory()) {
      subdirectories.push({ name: entry.name, ...child });
    } else if (entry.isFile()) {
      const checked = await resolveSafeExistingPathAsync(
        walk.systemRoot,
        join(walk.target.lexicalRoot, ...child.rel.split("/")),
        "file",
        entryUnsafeCode(child.memoryRelative),
        walk.target.unreadableCode,
        walk.anchorRoot,
      );
      if (checked && !(await visitFile(walk, child.memoryRelative))) {
        return;
      }
    } else {
      throw new Error(entryUnsafeCode(child.memoryRelative));
    }
  }
  for (const subdirectory of subdirectories) {
    walk.signal?.throwIfAborted();
    const physicalChild = await recheckListedDirectory(
      zoneRoot,
      join(dir, subdirectory.name),
      entryUnsafeCode(subdirectory.memoryRelative),
      walk.target.unreadableCode,
    );
    if (physicalChild) {
      await walkByPath(walk, zoneRoot, physicalChild, subdirectory.rel);
    }
    if (walk.stopped) {
      return;
    }
  }
}

/**
 * Hand every file under a zone to `visit`, as a path RELATIVE TO THE MEMORY
 * ROOT (e.g. "user/finance/Q1-budget.csv"), the same shape a zone's
 * `.organized.json` manifest records, until `visit` answers false. Dotfiles
 * and dot-dirs are skipped, so the manifest itself (and any `.git` noise) is
 * ignored. An entry that is neither a directory nor a regular file (a link, a
 * junction, a socket) is refused, never followed, and so is a listed directory
 * swapped for a link before it is read.
 */
export async function walkZoneFiles(
  systemRoot: string,
  target: ZoneTarget,
  ownsPath: (relativeToMemory: string) => boolean,
  signal: AbortSignal | undefined,
  visit: ZoneFileVisitor,
  anchorRoot?: string | null,
): Promise<void> {
  const walk: ZoneWalk = { systemRoot, anchorRoot, target, ownsPath, signal, visit, stopped: false };
  if (descriptorWalkAvailable()) {
    const root = await openSafeExistingAsync(
      systemRoot,
      target.lexicalRoot,
      "directory",
      target.unsafeCode,
      target.unreadableCode,
      anchorRoot,
    );
    if (!root) {
      return;
    }
    try {
      await walkByDescriptor(walk, root.handle.fd, "", 0);
    } finally {
      await root.handle.close();
    }
    return;
  }
  const physicalRoot = await resolveSafeExistingPathAsync(
    systemRoot,
    target.lexicalRoot,
    "directory",
    target.unsafeCode,
    target.unreadableCode,
    anchorRoot,
  );
  if (physicalRoot) {
    await walkByPath(walk, physicalRoot, physicalRoot, "");
  }
}

/**
 * Descriptor-validated cached zone diff for the regular pending-work scan (no
 * `admitted` keys). Each directory is still opened through its parent's open
 * descriptor with `O_DIRECTORY | O_NOFOLLOW` and `fstat`ed, so hostile swaps,
 * links, sockets and unreadable folders fail with the exact refusal codes. A
 * folder whose `(dev, ino, mtimeMs, ctimeMs)` and zone manifest stamp match
 * its last complete scan reuses its cached unmanifested file list and
 * subdirectories without calling `opendir` or re-checking already-organized
 * entries.
 */
export async function walkZoneNewFilesCached(params: {
  systemRoot: string;
  anchorRoot?: string | null;
  target: ZoneTarget;
  ownsPath: (relativeToMemory: string) => boolean;
  signal: AbortSignal | undefined;
  policyFingerprint: string;
  loadManifest: () => Promise<{ strings: ReadonlySet<string>; stamp: string }>;
}): Promise<string[]> {
  const { systemRoot, anchorRoot, target, ownsPath, signal, policyFingerprint, loadManifest } = params;
  const cacheKey = `${resolve(systemRoot)}\0${target.lexicalRoot}\0${policyFingerprint}`;
  const previousDirs = getCachedZoneTree(cacheKey)?.dirs;
  const root = await openSafeExistingAsync(
    systemRoot,
    target.lexicalRoot,
    "directory",
    target.unsafeCode,
    target.unreadableCode,
    anchorRoot,
  );
  if (!root) {
    deleteCachedZoneTree(cacheKey);
    return [];
  }

  let manifestLoaded: { strings: ReadonlySet<string>; stamp: string } | undefined;
  const getManifest = async (): Promise<{ strings: ReadonlySet<string>; stamp: string }> => {
    manifestLoaded ??= await loadManifest();
    return manifestLoaded;
  };

  const newFiles: string[] = [];
  const nextDirs = new Map<string, CachedZoneDir>();
  let stopped = false;

  const walkChild = (rel: string, name: string): { rel: string; memoryRelative: string } | null => {
    if (name.startsWith(".")) {
      return null;
    }
    const childRel = rel ? `${rel}/${name}` : name;
    const memoryRelative = `${target.zone}/${childRel}`;
    return ownsPath(memoryRelative) ? { rel: childRel, memoryRelative } : null;
  };

  const visitDir = async (dirFd: number, stats: Stats, rel: string, depth: number): Promise<void> => {
    signal?.throwIfAborted();
    const cached = previousDirs?.get(rel);
    let subdirs: ListedDirectory[] | null = null;

    if (cached && !cached.capped && matchesDirStamp(cached, stats)) {
      if (!cached.hasFiles) {
        memorySpacePendingCacheCounters.zoneDirCacheHits += 1;
        nextDirs.set(rel, cached);
        subdirs = cached.subdirs;
      } else {
        const manifest = await getManifest();
        if (cached.manifestStamp === manifest.stamp) {
          memorySpacePendingCacheCounters.zoneDirCacheHits += 1;
          nextDirs.set(rel, cached);
          for (const file of cached.newFiles) {
            if (newFiles.length >= PENDING_ENTRIES_MAX) {
              stopped = true;
              return;
            }
            newFiles.push(file);
            if (newFiles.length >= PENDING_ENTRIES_MAX) {
              stopped = true;
              return;
            }
          }
          subdirs = cached.subdirs;
        }
      }
    }

    if (subdirs === null) {
      memorySpacePendingCacheCounters.zoneDirListings += 1;
      const listedSubdirs: ListedDirectory[] = [];
      const dirNewFiles: string[] = [];
      let hasFiles = false;
      let dirCapped = false;
      for await (const entry of listDirectoryEntries(descriptorPath(dirFd), target.unreadableCode)) {
        signal?.throwIfAborted();
        const child = walkChild(rel, entry.name);
        if (!child) {
          continue;
        }
        if (entry.isFile()) {
          hasFiles = true;
          const manifest = await getManifest();
          if (!manifest.strings.has(child.memoryRelative)) {
            dirNewFiles.push(child.memoryRelative);
            newFiles.push(child.memoryRelative);
            if (newFiles.length >= PENDING_ENTRIES_MAX) {
              dirCapped = true;
              stopped = true;
              break;
            }
          }
          continue;
        }
        if (!entry.isDirectory()) {
          throw new Error(entryUnsafeCode(child.memoryRelative));
        }
        listedSubdirs.push({ name: entry.name, ...child });
      }
      if (!dirCapped) {
        nextDirs.set(rel, {
          dev: stats.dev,
          ino: stats.ino,
          mtimeMs: stats.mtimeMs,
          ctimeMs: stats.ctimeMs,
          readAt: Date.now(),
          hasFiles,
          manifestStamp: hasFiles ? manifestLoaded!.stamp : "not-needed",
          newFiles: dirNewFiles,
          subdirs: listedSubdirs,
          capped: false,
        });
      }
      if (stopped) {
        return;
      }
      subdirs = listedSubdirs;
    }

    for (const subdirectory of subdirs) {
      signal?.throwIfAborted();
      if (depth >= ZONE_WALK_MAX_DEPTH) {
        throw tooDeep(target);
      }
      const opened = await openListedDirectoryAsync(
        dirFd,
        subdirectory.name,
        entryUnsafeCode(subdirectory.memoryRelative),
        target.unreadableCode,
      );
      if (!opened) {
        continue;
      }
      try {
        await visitDir(opened.handle.fd, opened.stats, subdirectory.rel, depth + 1);
      } finally {
        await opened.handle.close();
      }
      if (stopped) {
        return;
      }
    }
  };

  try {
    await visitDir(root.handle.fd, root.stats, "", 0);
    if (!stopped) {
      setCachedZoneTree(cacheKey, nextDirs);
    } else {
      deleteCachedZoneTree(cacheKey);
    }
    return newFiles;
  } catch (error) {
    if (!signal?.aborted) {
      deleteCachedZoneTree(cacheKey);
    }
    throw error;
  } finally {
    await root.handle.close();
  }
}
