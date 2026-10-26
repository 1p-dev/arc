/**
 * Removing an older incoming folder a turn has seen (lanes/files-and-wake.md
 * L9): only a folder of the exact shape this side derives, inside the landing
 * workspace's real root, with no link at any component, and never an unseen
 * send's. Not a version store: nothing here is restorable.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { workspaceGet } from "../../workspaces/manager.js";
import { SHARE_FOLDER, SHARE_INCOMING_FOLDER } from "../paths.js";

const FOLDER_SHAPE = new RegExp(`^${SHARE_FOLDER}/[a-f0-9]{16}/${SHARE_INCOMING_FOLDER}/[a-f0-9]{16}/[a-f0-9]{16}$`);

/** Remove the folder holding one incoming file; false when anything about it is not as derived. */
export async function removeIncomingFolder(params: {
  workspaceId: string;
  incomingPath: string;
  /** For a test: the workspace root, in place of the registry's. */
  root?: string;
}): Promise<boolean> {
  const folder = path.posix.dirname(params.incomingPath);
  if (!FOLDER_SHAPE.test(folder)) {
    return false;
  }
  const root = params.root ?? (await workspaceGet(params.workspaceId))?.localPath;
  if (!root) {
    return false;
  }
  try {
    const rootReal = await fs.realpath(root);
    let current = rootReal;
    for (const segment of folder.split("/")) {
      current = path.join(current, segment);
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return false;
      }
    }
    if ((await fs.realpath(current)) !== path.join(rootReal, ...folder.split("/"))) {
      return false;
    }
    await fs.rm(current, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}
