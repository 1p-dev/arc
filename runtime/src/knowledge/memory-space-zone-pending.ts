/**
 * The organize-once half of a Memory Space's pending work: the files in one
 * zone that its `.organized.json` manifest does not list yet. Read through
 * fs/promises with the same refusals as before the scan went asynchronous,
 * stopping between entries when the caller's signal aborts, and skipping a
 * directory or manifest that is gone by the time it is read
 * (`memory-space-pending-work.ts` says why).
 */

import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isContainedPath, isMissingPathError, resolveSafeExistingPathAsync } from "./memory-space-safe-path.js";
import { normalizeZonePath } from "./memory-systems.js";

/** Resolve one configured zone to its exact physical directory. Both lexical
 * and real-path containment are required so traversal and symlinked roots
 * cannot make a zone scan escape the Memory Space's indexed root. */
async function resolveZoneDirectory(
  systemRoot: string,
  memRoot: string,
  zonePath: string,
): Promise<{ zone: string; root: string; lexicalRoot: string } | null> {
  const zone = normalizeZonePath(zonePath);
  if (!zone) {
    throw new Error("engram_pending_zone_path_invalid");
  }
  const lexicalMemoryRoot = resolve(memRoot);
  const lexicalZoneRoot = resolve(lexicalMemoryRoot, ...zone.split("/"));
  if (!isContainedPath(lexicalMemoryRoot, lexicalZoneRoot)) {
    throw new Error(`engram_pending_zone_unsafe:${zone}`);
  }
  const physicalZoneRoot = await resolveSafeExistingPathAsync(
    systemRoot,
    lexicalZoneRoot,
    "directory",
    `engram_pending_zone_unsafe:${zone}`,
    `engram_pending_zone_unreadable:${zone}`,
  );
  return physicalZoneRoot ? { zone, root: physicalZoneRoot, lexicalRoot: lexicalZoneRoot } : null;
}

/**
 * A subdirectory its parent's listing named, checked again just before it is
 * read, because `readdir` follows a link and the listing is only as current as
 * the moment it was taken. The walk is asynchronous and can take seconds, so an
 * agent can swap a listed directory for a link out of the Space in between.
 *
 * A link in its place is refused, like a link the listing showed. Something
 * else in its place (a regular file) or nothing at all is skipped: it was
 * renamed under the walk, and what is there now is read on the next scan. The
 * directory is read through its real path once that is contained in the zone,
 * so only the one call between the check and the read is left open, as in the
 * synchronous walk this replaced.
 */
async function recheckListedDirectory(
  zoneRoot: string,
  listedPath: string,
  unsafeCode: string,
  unreadableCode: string,
): Promise<string | null> {
  let entry: Stats;
  let physical: string;
  try {
    entry = await lstat(listedPath);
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
 * List every file under a zone, as paths RELATIVE TO THE MEMORY ROOT
 * (e.g. "user/finance/Q1-budget.csv") — the same shape a zone's
 * `.organized.json` manifest records. Dotfiles and dot-dirs are skipped, so
 * the manifest itself (and any `.git` noise) is ignored. An entry that is
 * neither a directory nor a regular file (a link, a junction, a socket) is
 * refused, never followed, and so is a listed directory swapped for a link
 * before it is read (`recheckListedDirectory`).
 */
async function listZoneFilesRel(
  systemRoot: string,
  memRoot: string,
  zonePath: string,
  ownsPath: (relativeToMemory: string) => boolean,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  const resolved = await resolveZoneDirectory(systemRoot, memRoot, zonePath);
  if (!resolved) {
    return [];
  }
  const { zone, root } = resolved;
  const out: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissingPathError(error)) {
        return;
      }
      throw new Error(`engram_pending_zone_unreadable:${zone}`, { cause: error });
    }
    for (const e of entries) {
      signal?.throwIfAborted();
      if (e.name.startsWith(".")) {
        continue;
      } // skip .organized.json + dot-dirs
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const memoryRelative = `${zone}/${childRel}`;
      if (!ownsPath(memoryRelative)) {
        continue;
      }
      if (e.isDirectory()) {
        const physicalChild = await recheckListedDirectory(
          root,
          join(dir, e.name),
          `engram_pending_zone_entry_unsafe:${memoryRelative}`,
          `engram_pending_zone_unreadable:${zone}`,
        );
        if (physicalChild) {
          await walk(physicalChild, childRel);
        }
      } else if (e.isFile()) {
        out.push(memoryRelative);
      } else {
        throw new Error(`engram_pending_zone_entry_unsafe:${memoryRelative}`);
      }
    }
  };
  await walk(root, "");
  return out;
}

/** Collect every string value anywhere in a parsed JSON value (recursively). */
function collectStringsDeep(v: unknown, out: Set<string>): void {
  if (typeof v === "string") {
    out.add(v);
  } else if (Array.isArray(v)) {
    for (const x of v) {
      collectStringsDeep(x, out);
    }
  } else if (v && typeof v === "object") {
    for (const x of Object.values(v)) {
      collectStringsDeep(x, out);
    }
  }
}

/** Read the set of already-handled paths from a zone's `.organized.json`
 *  manifest. Tolerant of shape — the engram agent isn't schema-pinned, so it
 *  may write `["user/x.md", ...]` or `[{ original, filed, ... }, ...]`. We
 *  treat any path string mentioned anywhere in the file as "handled", so a
 *  file's current (filed) path matching marks it settled. A missing manifest
 *  is empty; an existing invalid or unsafe manifest fails preflight. */
async function readOrganizedManifest(systemRoot: string, memRoot: string, zonePath: string): Promise<Set<string>> {
  const resolved = await resolveZoneDirectory(systemRoot, memRoot, zonePath);
  if (!resolved) {
    return new Set();
  }
  const physicalManifest = await resolveSafeExistingPathAsync(
    systemRoot,
    join(resolved.lexicalRoot, ".organized.json"),
    "file",
    `engram_pending_manifest_unsafe:${resolved.zone}`,
    `engram_pending_manifest_unreadable:${resolved.zone}`,
  );
  if (!physicalManifest) {
    return new Set();
  }
  let raw: string;
  try {
    raw = await readFile(physicalManifest, "utf8");
  } catch (error) {
    if (isMissingPathError(error)) {
      return new Set();
    }
    throw new Error(`engram_pending_manifest_unreadable:${resolved.zone}`, { cause: error });
  }
  try {
    const set = new Set<string>();
    collectStringsDeep(JSON.parse(raw), set);
    return set;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`engram_pending_manifest_invalid:${resolved.zone}`, { cause: error });
    }
    throw new Error(`engram_pending_manifest_unreadable:${resolved.zone}`, { cause: error });
  }
}

/**
 * The files under a zone that its manifest does not list, as memory-root-relative
 * paths in directory order. `ownsPath` keeps out what belongs to a deeper zone
 * or a nested Memory Space; the manifest is read only when the zone holds files.
 */
export async function organizeOnceNewFiles(
  systemRoot: string,
  memRoot: string,
  zonePath: string,
  ownsPath: (relativeToMemory: string) => boolean,
  signal?: AbortSignal,
): Promise<string[]> {
  const present = await listZoneFilesRel(systemRoot, memRoot, zonePath, ownsPath, signal);
  if (present.length === 0) {
    return [];
  }
  signal?.throwIfAborted();
  const manifest = await readOrganizedManifest(systemRoot, memRoot, zonePath);
  return present.filter((file) => !manifest.has(file));
}
