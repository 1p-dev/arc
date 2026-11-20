/**
 * A recursive delete inside an agent-writable folder that never follows a link (#151).
 *
 * Every folder is held and proven before it is listed, and every entry is looked at and removed through the
 * folder that holds it (`pinned-tree-folders.ts` says how, with a descriptor on Linux and by re-checked real paths
 * elsewhere). A link is removed as itself and never followed, a hard link loses one name, and an entry that is no
 * longer what was seen a moment ago refuses the walk (`workspace_directory_changed`), leaving the rest in place.
 *
 * Every recursive delete of a workspace path goes through `removePinnedTree`; never `fs.rm(..., { recursive: true })`
 * on one. Not converted, on purpose: the pptx preview cache (`pptx-preview-cache.ts`, `pptx-preview.ts`), which
 * deletes under the state dir's protected cache, a tree no agent can write.
 */

import type { Stats } from "node:fs";
import { assertEntryName, type PinnedDirectory } from "./pinned-fs.js";
import {
  checkedRoot,
  type FolderIdentity,
  heldFolder,
  look,
  sameEntry,
  TREE_CHANGED,
  type TreeFolder,
} from "./pinned-tree-folders.js";

/** How deep a walk goes before it refuses: each folder on the way holds one descriptor open below it. */
export const PINNED_TREE_MAX_DEPTH = 256;

export type RemovedTree = { removed: boolean; entries: number };

const NOT_THERE: RemovedTree = { removed: false, entries: 0 };

async function openFolder(holder: TreeFolder, name: string, seen: Stats, depth: number): Promise<TreeFolder | null> {
  if (depth > PINNED_TREE_MAX_DEPTH) {
    throw new Error("workspace_tree_too_deep");
  }
  return await holder.open(name, seen);
}

/**
 * Removes `name` from `holder`, which `seen` describes: a folder with everything in it, or any other entry as itself.
 * Answers how many names the folder held (0 for anything else, and for a folder that went before it was opened).
 */
async function removeEntry(holder: TreeFolder, name: string, seen: Stats, depth: number): Promise<number> {
  if (!seen.isDirectory()) {
    await holder.unlink(name, seen);
    return 0;
  }
  const folder = await openFolder(holder, name, seen, depth);
  if (!folder) {
    return 0;
  }
  let names: string[];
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

/**
 * Removes the entry `segments` names under the pinned folder `parent`: a folder and everything in it, or a file or a
 * link as itself. The segments before the last are folders on the way, each opened as every folder inside is, so a
 * link or a file among them refuses.
 *
 * - `expected` refuses an entry that is not that folder now (the one the caller checked).
 * - `missingOk` answers `removed: false` for an entry, or a folder on the way, that is not there; without it a missing
 *   entry rejects with ENOENT, as `fs.rm` without `force` did.
 *
 * `entries` is how many names the folder itself held when it was removed (0 for anything else). The pin decides how
 * the walk reaches entries: through its descriptor where it holds one, by re-checked real paths where it does not.
 */
export async function removePinnedTree(
  parent: PinnedDirectory,
  segments: readonly string[],
  options: { expected?: FolderIdentity; missingOk?: boolean } = {},
): Promise<RemovedTree> {
  const name = segments.at(-1);
  if (name === undefined) {
    throw new Error("invalid_workspace_path");
  }
  for (const segment of segments) {
    assertEntryName(segment);
  }
  const onTheWay: TreeFolder[] = [];
  try {
    let holder = parent.fd === undefined ? await checkedRoot(parent.real) : heldFolder(parent.fd);
    for (const segment of segments.slice(0, -1)) {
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
    const seen = options.missingOk ? await look(holder, name) : await holder.lstat(name);
    if (!seen) {
      return NOT_THERE;
    }
    if (options.expected && (!seen.isDirectory() || !sameEntry(seen, options.expected))) {
      throw new Error(TREE_CHANGED);
    }
    return { removed: true, entries: await removeEntry(holder, name, seen, onTheWay.length) };
  } finally {
    for (const folder of onTheWay.toReversed()) {
      await folder.close();
    }
  }
}
