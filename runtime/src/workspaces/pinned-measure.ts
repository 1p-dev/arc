/**
 * What a recursive delete of a folder would take, counted the way `removePinnedTree` walks (`pinned-tree.ts`, #151):
 * through held folders, a link counted as itself and never followed, so a subfolder an agent swaps for a link mid-count
 * adds nothing from where the link points. The apps remove's dry run is its user (`apps/write.ts`).
 */

import type { Stats } from "node:fs";
import { assertEntryName, type PinnedDirectory } from "./pinned-fs.js";
import { look, loggingTreeChange, TREE_CHANGED, type TreeFolder } from "./pinned-tree-folders.js";
import { holdPinnedFolder, openFolder, walkOf } from "./pinned-tree.js";

export type PinnedTreeMeasure = { files: number; bytes: number };

async function measureFolder(
  holder: TreeFolder,
  name: Buffer,
  seen: Stats,
  depth: number,
  measure: PinnedTreeMeasure,
  budget: { left: number },
): Promise<void> {
  const folder = await openFolder(holder, name, seen, depth);
  if (!folder) {
    return;
  }
  try {
    for (const child of await folder.list()) {
      if (budget.left <= 0) {
        return;
      }
      budget.left -= 1;
      const childSeen = await look(folder, child);
      if (childSeen?.isDirectory()) {
        await measureFolder(folder, child, childSeen, depth + 1, measure, budget);
      } else if (childSeen) {
        measure.files += 1;
        measure.bytes += childSeen.size;
      }
    }
  } finally {
    await folder.close();
  }
}

/**
 * The files (anything that is not a folder, a link included) and their bytes under the folder `name` in `parent`. The
 * walk stops after `maxEntries` entries, since an agent can fill a folder with any number. A `name` that is not a
 * folder refuses.
 */
export async function measurePinnedTree(
  parent: PinnedDirectory,
  name: string,
  maxEntries: number,
): Promise<PinnedTreeMeasure> {
  const entry = Buffer.from(assertEntryName(name));
  return await loggingTreeChange("measure", walkOf(parent), async () => {
    const holder = await holdPinnedFolder(parent);
    const seen = await holder.lstat(entry);
    if (!seen.isDirectory()) {
      throw new Error(TREE_CHANGED);
    }
    const measure: PinnedTreeMeasure = { files: 0, bytes: 0 };
    await measureFolder(holder, entry, seen, 0, measure, { left: maxEntries });
    return measure;
  });
}
