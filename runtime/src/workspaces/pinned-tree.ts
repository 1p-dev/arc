/**
 * A recursive delete, and the count a dry run gives of one, that never follow a link.
 *
 * Here each folder is opened through the descriptor of the folder above it without following a link
 * (`openListedDirectoryAsync`: `O_DIRECTORY | O_NOFOLLOW` on `/proc/self/fd/<fd>/<name>`), proven to be the folder
 * that was just looked at (device and inode), and listed through its own descriptor. Every entry is looked at (`lstat`)
 * and removed through the descriptor of the folder that holds it, never by a joined path, so a swap of any name above
 * it cannot redirect it. A link is removed as the link it is, which never touches what it points to; an entry that is
 * no longer what it was a moment ago refuses the walk (`workspace_directory_changed`), leaving the rest in place.
 *
 * That needs Linux with /proc, where the runtime runs (`descriptorWalkAvailable()`, the probe the Memory Space walk
 * uses). Elsewhere Node cannot act relative to a held folder, and both walk by checked real paths instead
 * (`pinned-tree-by-path.ts`): each folder is re-checked by `lstat`, `realpath` and its inode before it is listed and
 * before each entry in it is touched, and no link is followed. That narrows the window to the gap between two calls and
 * does not close it, the limit the 4.0.28 containment work states for every workspace operation off Linux.
 */

import type { Stats } from "node:fs";
import { lstat, readdir, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { descriptorPath, descriptorWalkAvailable } from "../knowledge/memory-space-descriptor-walk.js";
import { openListedDirectoryAsync } from "../knowledge/memory-space-safe-open.js";
import type { PinnedDirectory } from "./pinned-fs.js";
import { measureTreeByPath, removeTreeByPath } from "./pinned-tree-by-path.js";

const CHANGED = "workspace_directory_changed";
const UNREADABLE = "workspace_tree_unreadable";

/** How deep a walk goes before it refuses: each folder on the way holds one descriptor open below it. */
export const PINNED_TREE_MAX_DEPTH = 256;

export type FolderIdentity = { dev: number; ino: number };

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

/** The pin's descriptor when the walk can go through it; undefined sends the walk by checked real paths. */
function walkDescriptor(parent: PinnedDirectory): number | undefined {
  return parent.fd !== undefined && descriptorWalkAvailable() ? parent.fd : undefined;
}

/** `name` in the folder open as `dirFd`, as `lstat` sees it there, or null when it is gone. */
async function look(dirFd: number, name: string): Promise<Stats | null> {
  try {
    return await lstat(descriptorPath(dirFd, name));
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** Opens the folder `name` that `seen` describes, through `dirFd`: a link there now, or another folder, refuses. */
async function openSeenFolder(dirFd: number, name: string, seen: FolderIdentity, depth: number): Promise<FileHandle> {
  if (depth > PINNED_TREE_MAX_DEPTH) {
    throw new Error("workspace_tree_too_deep");
  }
  const opened = await openListedDirectoryAsync(dirFd, name, CHANGED, UNREADABLE);
  if (!opened) {
    throw new Error(CHANGED);
  }
  if (opened.stats.dev !== seen.dev || opened.stats.ino !== seen.ino) {
    await opened.handle.close();
    throw new Error(CHANGED);
  }
  return opened.handle;
}

/**
 * Removes `name` from the folder open as `dirFd`: a folder with everything in it, or any other entry as itself.
 * Answers how many names the folder held (0 for anything else).
 */
async function removeEntry(dirFd: number, name: string, seen: Stats, depth: number): Promise<number> {
  const at = descriptorPath(dirFd, name);
  if (!seen.isDirectory()) {
    await unlink(at).catch((error: unknown) => {
      // Gone already is done. A folder in its place since the look (EISDIR) is a swap.
      if (errorCode(error) === "EISDIR") {
        throw new Error(CHANGED, { cause: error });
      }
      if (errorCode(error) !== "ENOENT") {
        throw error;
      }
    });
    return 0;
  }
  const folder = await openSeenFolder(dirFd, name, seen, depth);
  let children: string[];
  try {
    children = await readdir(descriptorPath(folder.fd));
    for (const child of children) {
      const childSeen = await look(folder.fd, child);
      if (childSeen) {
        await removeEntry(folder.fd, child, childSeen, depth + 1);
      }
    }
  } finally {
    await folder.close();
  }
  await rmdir(at).catch((error: unknown) => {
    // Something other than this folder has the name now (ENOTDIR: a link or a file).
    if (errorCode(error) === "ENOTDIR") {
      throw new Error(CHANGED, { cause: error });
    }
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  });
  return children.length;
}

/**
 * Removes the entry `segments` names under the pinned folder `parent`: a folder and everything in it, or a file or a
 * link as itself. The segments before the last are folders on the way, each opened as every folder inside is.
 *
 * - `expected` refuses an entry that is not that folder now (the one the caller checked).
 * - `missingOk` answers `removed: false` for an entry, or a folder on the way, that is not there; without it a missing
 *   entry throws `ENOENT`.
 *
 * `entries` is how many names the folder itself held when it was removed (0 for anything else). Where the descriptor
 * walk is unavailable the same is done by checked real paths (`removeTreeByPath`).
 */
export async function removePinnedTree(
  parent: PinnedDirectory,
  segments: readonly string[],
  options: { expected?: FolderIdentity; missingOk?: boolean } = {},
): Promise<{ removed: boolean; entries: number }> {
  const name = segments.at(-1);
  if (name === undefined) {
    throw new Error("invalid_workspace_path");
  }
  const held = walkDescriptor(parent);
  if (held === undefined) {
    return await removeTreeByPath(parent.real, segments, options, PINNED_TREE_MAX_DEPTH);
  }
  const onTheWay: FileHandle[] = [];
  try {
    let dirFd = held;
    for (const segment of segments.slice(0, -1)) {
      const seen = await look(dirFd, segment);
      if (!seen && options.missingOk) {
        return { removed: false, entries: 0 };
      }
      if (!seen?.isDirectory()) {
        throw new Error(CHANGED);
      }
      const folder = await openSeenFolder(dirFd, segment, seen, onTheWay.length);
      onTheWay.push(folder);
      dirFd = folder.fd;
    }
    const seen = options.missingOk ? await look(dirFd, name) : await lstat(descriptorPath(dirFd, name));
    if (!seen) {
      return { removed: false, entries: 0 };
    }
    if (
      options.expected &&
      (!seen.isDirectory() || seen.dev !== options.expected.dev || seen.ino !== options.expected.ino)
    ) {
      throw new Error(CHANGED);
    }
    return { removed: true, entries: await removeEntry(dirFd, name, seen, onTheWay.length) };
  } finally {
    for (const folder of onTheWay.toReversed()) {
      await folder.close();
    }
  }
}

export type PinnedTreeMeasure = { files: number; bytes: number };

/**
 * What removing the folder `name` in `parent` would take: its files (anything that is not a folder, a link included)
 * and their bytes, walked as `removePinnedTree` walks, so a link is counted as itself and never followed. The walk stops
 * after `maxEntries` entries, since an agent can fill a folder with any number. A `name` that is not a folder refuses.
 * Where the descriptor walk is unavailable the count goes by checked real paths (`measureTreeByPath`).
 */
export async function measurePinnedTree(
  parent: PinnedDirectory,
  name: string,
  maxEntries: number,
): Promise<PinnedTreeMeasure> {
  const dirFd = walkDescriptor(parent);
  if (dirFd === undefined) {
    return await measureTreeByPath(parent.real, name, maxEntries, PINNED_TREE_MAX_DEPTH);
  }
  const seen = await lstat(descriptorPath(dirFd, name));
  if (!seen.isDirectory()) {
    throw new Error(CHANGED);
  }
  const measure: PinnedTreeMeasure = { files: 0, bytes: 0 };
  await measureFolder(dirFd, name, seen, 0, measure, { left: maxEntries });
  return measure;
}

async function measureFolder(
  dirFd: number,
  name: string,
  seen: Stats,
  depth: number,
  measure: PinnedTreeMeasure,
  budget: { left: number },
): Promise<void> {
  const folder = await openSeenFolder(dirFd, name, seen, depth);
  try {
    for (const child of await readdir(descriptorPath(folder.fd))) {
      if (budget.left <= 0) {
        return;
      }
      budget.left -= 1;
      const childSeen = await look(folder.fd, child);
      if (childSeen?.isDirectory()) {
        await measureFolder(folder.fd, child, childSeen, depth + 1, measure, budget);
      } else if (childSeen) {
        measure.files += 1;
        measure.bytes += childSeen.size;
      }
    }
  } finally {
    await folder.close();
  }
}
