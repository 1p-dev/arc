/**
 * A recursive delete inside an agent-writable folder that never follows a link (#151).
 *
 * Every folder is held and proven before it is listed, and every entry is looked at and removed through the
 * folder that holds it (`pinned-tree-folders.ts` says how, with a descriptor on Linux and by re-checked real paths
 * elsewhere). A link is removed as itself and never followed, a hard link loses one name, and an entry that is no
 * longer what was seen a moment ago refuses the walk (`workspace_directory_changed`), leaving the rest in place.
 *
 * Every recursive delete of a workspace or flow tree goes through `removePinnedTree`, and every recursive copy through
 * `copyPinnedTree` (`pinned-copy.ts`); `recursive-tree-ops.guard.test.ts` fails on a recursive `rm` or `cp` anywhere
 * else in `workspaces/`, `flowdown/` and `apps/`, except the state-dir trees it names with their reasons.
 */

import { realpathSync, type Stats } from "node:fs";
import { basename, dirname } from "node:path";
import { assertEntryName, pinContainedDirectorySync, type PinnedDirectory } from "./pinned-fs.js";
import { checkedRoot } from "./pinned-tree-checked.js";
import {
  errorCode,
  type FolderIdentity,
  look,
  loggingTreeChange,
  sameEntry,
  TREE_CHANGED,
  type TreeFolder,
} from "./pinned-tree-folders.js";
import { heldRoot } from "./pinned-tree-held.js";

/** How deep a walk goes before it refuses: each folder on the way holds one descriptor open below it. */
export const PINNED_TREE_MAX_DEPTH = 256;

export type RemovedTree = { removed: boolean; entries: number };

const NOT_THERE: RemovedTree = { removed: false, entries: 0 };

/** The pinned folder, reached the way its pin allows: through its descriptor, or by its re-checked real path. */
export async function holdPinnedFolder(pin: PinnedDirectory): Promise<TreeFolder> {
  return pin.fd === undefined ? await checkedRoot(pin.real) : heldRoot(pin.fd);
}

/**
 * Holds the folder `dir`, proven to be under `root` once both are followed to their real paths, for the length of
 * `use`. The default root is the folder itself, for a caller whose path is its own record (a build directory, a cache).
 * `dirReal`, when given, is the real path the folder must have: a folder on the way swapped for a link to another
 * folder still inside the root refuses too.
 */
export async function withPinnedFolder<T>(
  dir: string,
  use: (pin: PinnedDirectory) => Promise<T>,
  root: string = dir,
  dirReal?: string,
): Promise<T> {
  const pin = pinContainedDirectorySync(realpathSync(root), dir, undefined, dirReal);
  try {
    return await use(pin);
  } finally {
    pin.close();
  }
}

/**
 * Removes `target` (a folder with everything in it, or anything else as itself) through the held walk, with its folder
 * proven under `root` once both are followed to their real paths. `root` is a folder the agent cannot replace, such as
 * the workspace a tree sits in, so a folder on the way swapped for a link out refuses rather than leading the delete out
 * (#152). Nothing there, the folder above included, is not an error; a folder that goes while the walk is in it is,
 * since the tree may still stand. This stands where `fs.rm(target, { recursive: true, force: true })` stood for a
 * caller that holds a path rather than a pin. `folderReal`, when given, is the real path `target`'s folder must have
 * (`withPinnedFolder`'s `dirReal`), for a caller whose root holds other folders the target must never be found in.
 */
export async function removeTreeAt(target: string, root: string, folderReal?: string): Promise<RemovedTree> {
  let pinned = false;
  try {
    return await withPinnedFolder(
      dirname(target),
      (pin) => {
        pinned = true;
        return removePinnedTree(pin, [basename(target)], { missingOk: true });
      },
      root,
      folderReal,
    );
  } catch (error) {
    if (!pinned && errorCode(error) === "ENOENT") {
      return NOT_THERE;
    }
    throw error;
  }
}

export function walkOf(pin: PinnedDirectory): "held" | "checked" {
  return pin.fd === undefined ? "checked" : "held";
}

/** `segments` as entry names, each checked to be one entry (not empty, `.`, `..` or a path). */
export function entryNames(segments: readonly string[]): Buffer[] {
  if (segments.length === 0) {
    throw new Error("invalid_workspace_path");
  }
  return segments.map((segment) => Buffer.from(assertEntryName(segment)));
}

export async function openFolder(
  holder: TreeFolder,
  name: Buffer,
  seen: Stats,
  depth: number,
): Promise<TreeFolder | null> {
  if (depth > PINNED_TREE_MAX_DEPTH) {
    throw new Error("workspace_tree_too_deep");
  }
  return await holder.open(name, seen);
}

/**
 * Removes `name` from `holder`, which `seen` describes: a folder with everything in it, or any other entry as itself.
 * Answers how many names the folder held (0 for anything else, and for a folder that went before it was opened).
 */
async function removeEntry(holder: TreeFolder, name: Buffer, seen: Stats, depth: number): Promise<number> {
  if (!seen.isDirectory()) {
    await holder.unlink(name, seen);
    return 0;
  }
  const folder = await openFolder(holder, name, seen, depth);
  if (!folder) {
    return 0;
  }
  let names: Buffer[];
  try {
    names = await folder.list();
    for (const child of names) {
      const childSeen = await look(folder, child);
      if (childSeen) {
        await removeEntry(folder, child, childSeen, depth + 1);
      }
    }
  } finally {
    await folder.close();
  }
  await holder.rmdir(name);
  return names.length;
}

/** Removes the folder `name` from `holder` only when it is empty; anything else in its place refuses. */
async function removeIfEmpty(holder: TreeFolder, name: Buffer): Promise<RemovedTree> {
  try {
    await holder.rmdir(name);
    return { removed: true, entries: 0 };
  } catch (error) {
    if (errorCode(error) === "ENOTEMPTY" || errorCode(error) === "EEXIST") {
      return NOT_THERE;
    }
    throw error;
  }
}

/**
 * Removes the entry `segments` names under the pinned folder `parent`: a folder and everything in it, or a file or a
 * link as itself. The segments before the last are folders on the way, each opened as every folder inside is, so a
 * link or a file among them refuses.
 *
 * - `expected` refuses an entry that is not that one now (the folder or file the caller checked or made).
 * - `missingOk` answers `removed: false` for an entry, or a folder on the way, that is not there; without it a missing
 *   entry rejects with ENOENT, as `fs.rm` without `force` did.
 * - `emptyOnly` removes a folder only while nothing is in it, and answers `removed: false` for one something has put a
 *   name in: a failed copy's folders on the way, which another copy may have filled since.
 *
 * `entries` is how many names the folder itself held when it was removed (0 for anything else).
 */
export async function removePinnedTree(
  parent: PinnedDirectory,
  segments: readonly string[],
  options: { expected?: FolderIdentity; missingOk?: boolean; emptyOnly?: boolean } = {},
): Promise<RemovedTree> {
  const names = entryNames(segments);
  return await loggingTreeChange("remove", walkOf(parent), async () => {
    const onTheWay: TreeFolder[] = [];
    try {
      let holder = await holdPinnedFolder(parent);
      for (const segment of names.slice(0, -1)) {
        const seen = options.missingOk ? await look(holder, segment) : await holder.lstat(segment);
        if (seen && !seen.isDirectory()) {
          throw new Error(TREE_CHANGED);
        }
        const folder = seen ? await openFolder(holder, segment, seen, onTheWay.length) : null;
        if (!folder) {
          if (options.missingOk) {
            return NOT_THERE;
          }
          // It was there at the look and went before the open.
          throw new Error(TREE_CHANGED);
        }
        onTheWay.push(folder);
        holder = folder;
      }
      // `entryNames` refuses an empty list, so there is a last name.
      const name = names.at(-1) as Buffer;
      const seen = options.missingOk ? await look(holder, name) : await holder.lstat(name);
      if (!seen) {
        return NOT_THERE;
      }
      if (options.expected && !sameEntry(seen, options.expected)) {
        throw new Error(TREE_CHANGED);
      }
      if (options.emptyOnly) {
        return await removeIfEmpty(holder, name);
      }
      return { removed: true, entries: await removeEntry(holder, name, seen, onTheWay.length) };
    } finally {
      for (const folder of onTheWay.toReversed()) {
        await folder.close();
      }
    }
  });
}
