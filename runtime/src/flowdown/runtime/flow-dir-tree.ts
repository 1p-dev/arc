/**
 * Copying an accepted snapshot into a new flow folder, and removing that folder again when the new flow is refused
 * (`flow_instantiate`, `build-patch.ts`). The flows folder is in a workspace, where an agent can swap a folder for a
 * link while either runs, so both go through held folders (#151): the copy reads and writes nothing through a link, and
 * the removal follows none. The flows folder itself is proven to be inside the workspace first, where the workspace has
 * a record (`resolveWorkspaceRoot`); without one it is held as it is.
 */

import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { copyPinnedTree } from "../../workspaces/pinned-copy.js";
import { removePinnedTree, withPinnedFolder } from "../../workspaces/pinned-tree.js";

/** `<flowsDir>/<name>`, with the workspace the flows folder must be inside, when there is a record of one. */
export type FlowFolder = { workspaceRoot: string | undefined; flowsDir: string; name: string };

/** Copies the folder `from` (followed to its real path) to `<flowsDir>/<name>`, which must not exist. */
export async function copyIntoNewFlowFolder(from: string, to: FlowFolder): Promise<void> {
  const source = realpathSync(from);
  await withPinnedFolder(dirname(source), (held) =>
    withPinnedFolder(
      to.flowsDir,
      (flows) =>
        copyPinnedTree(
          { pin: held, name: basename(source) },
          { pin: flows, segments: [to.name] },
          { folderOnly: true },
        ),
      to.workspaceRoot ?? to.flowsDir,
    ),
  );
}

/** Removes `<flowsDir>/<name>` and everything in it, when it is there. */
export async function removeFlowFolder(folder: FlowFolder): Promise<void> {
  await withPinnedFolder(
    folder.flowsDir,
    (flows) => removePinnedTree(flows, [folder.name], { missingOk: true }),
    folder.workspaceRoot ?? folder.flowsDir,
  );
}
