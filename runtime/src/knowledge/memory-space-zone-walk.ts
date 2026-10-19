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
 */

import type { Dirent } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { descriptorPath, descriptorWalkAvailable } from "./memory-space-descriptor-walk.js";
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

type ZoneWalk = {
  systemRoot: string;
  target: ZoneTarget;
  ownsPath: (relativeToMemory: string) => boolean;
  signal: AbortSignal | undefined;
  out: string[];
};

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

async function listDirectory(path: string, unreadableCode: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) {
      return [];
    }
    throw new Error(unreadableCode, { cause: error });
  }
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
  for (const entry of await listDirectory(descriptorPath(dirFd), walk.target.unreadableCode)) {
    walk.signal?.throwIfAborted();
    const child = zoneChild(walk, rel, entry.name);
    if (!child) {
      continue;
    }
    if (entry.isFile()) {
      walk.out.push(child.memoryRelative);
      continue;
    }
    if (!entry.isDirectory()) {
      throw new Error(entryUnsafeCode(child.memoryRelative));
    }
    if (depth >= ZONE_WALK_MAX_DEPTH) {
      throw tooDeep(walk.target);
    }
    const opened = await openListedDirectoryAsync(
      dirFd,
      entry.name,
      entryUnsafeCode(child.memoryRelative),
      walk.target.unreadableCode,
    );
    if (!opened) {
      continue;
    }
    try {
      await walkByDescriptor(walk, opened.handle.fd, child.rel, depth + 1);
    } finally {
      await opened.handle.close();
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
  for (const entry of await listDirectory(dir, walk.target.unreadableCode)) {
    walk.signal?.throwIfAborted();
    const child = zoneChild(walk, rel, entry.name);
    if (!child) {
      continue;
    }
    if (entry.isDirectory()) {
      const physicalChild = await recheckListedDirectory(
        zoneRoot,
        join(dir, entry.name),
        entryUnsafeCode(child.memoryRelative),
        walk.target.unreadableCode,
      );
      if (physicalChild) {
        await walkByPath(walk, zoneRoot, physicalChild, child.rel);
      }
    } else if (entry.isFile()) {
      const checked = await resolveSafeExistingPathAsync(
        walk.systemRoot,
        join(walk.target.lexicalRoot, ...child.rel.split("/")),
        "file",
        entryUnsafeCode(child.memoryRelative),
        walk.target.unreadableCode,
      );
      if (checked) {
        walk.out.push(child.memoryRelative);
      }
    } else {
      throw new Error(entryUnsafeCode(child.memoryRelative));
    }
  }
}

/**
 * List every file under a zone, as paths RELATIVE TO THE MEMORY ROOT
 * (e.g. "user/finance/Q1-budget.csv") — the same shape a zone's
 * `.organized.json` manifest records. Dotfiles and dot-dirs are skipped, so
 * the manifest itself (and any `.git` noise) is ignored. An entry that is
 * neither a directory nor a regular file (a link, a junction, a socket) is
 * refused, never followed, and so is a listed directory swapped for a link
 * before it is read.
 */
export async function listZoneFiles(
  systemRoot: string,
  target: ZoneTarget,
  ownsPath: (relativeToMemory: string) => boolean,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  const walk: ZoneWalk = { systemRoot, target, ownsPath, signal, out: [] };
  if (descriptorWalkAvailable()) {
    const root = await openSafeExistingAsync(
      systemRoot,
      target.lexicalRoot,
      "directory",
      target.unsafeCode,
      target.unreadableCode,
    );
    if (!root) {
      return [];
    }
    try {
      await walkByDescriptor(walk, root.handle.fd, "", 0);
    } finally {
      await root.handle.close();
    }
    return walk.out;
  }
  const physicalRoot = await resolveSafeExistingPathAsync(
    systemRoot,
    target.lexicalRoot,
    "directory",
    target.unsafeCode,
    target.unreadableCode,
  );
  if (physicalRoot) {
    await walkByPath(walk, physicalRoot, physicalRoot, "");
  }
  return walk.out;
}
