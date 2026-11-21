import { promises as fs } from "node:fs";
import path from "node:path";
import { duplicateNames } from "../../workspaces/duplicate-name.js";
import { copyPinnedTree, CopyRefusedError, failureCode } from "../../workspaces/pinned-copy.js";
import { withPinnedFolder } from "../../workspaces/pinned-tree.js";

/** What an archive left behind: entries not copied, by reason (never a name, the note is logged), and shared files. */
export type ArchivedFiles = { folder: string; notCopied: Map<string, number>; sharedFilesLeftOut: number };

/**
 * "Keep files" on an agent's delete: every top entry of its workspace copied into `_archived-<id>` in the default
 * workspace, or `_archived-<id> (copy)` and on when an agent of that id was archived before. The copy walks held
 * folders (#152), since the agent may still be writing its workspace: a folder swapped for a link mid-walk is never
 * followed, and a link is copied as a link. A hard-linked file is left out and counted, so the rest of its folder still
 * lands; one entry that fails costs only that entry.
 */
export async function archiveAgentFiles(params: {
  agentWorkspace: string;
  defaultWorkspace: string;
  agentId: string;
}): Promise<ArchivedFiles> {
  const folder = await makeArchiveFolder(params.defaultWorkspace, `_archived-${params.agentId}`);
  const archived: ArchivedFiles = { folder, notCopied: new Map(), sharedFilesLeftOut: 0 };
  const entries = await fs.readdir(params.agentWorkspace);
  await withPinnedFolder(params.agentWorkspace, (from) =>
    withPinnedFolder(
      path.join(params.defaultWorkspace, folder),
      async (into) => {
        for (const entry of entries) {
          try {
            const copied = await copyPinnedTree(
              { pin: from, name: entry },
              { pin: into, segments: [entry] },
              { skipSharedFiles: true },
            );
            archived.sharedFilesLeftOut += copied.sharedFilesLeftOut;
          } catch (error) {
            const reason = error instanceof CopyRefusedError ? error.refusal : failureCode(error);
            archived.notCopied.set(reason, (archived.notCopied.get(reason) ?? 0) + 1);
          }
        }
      },
      params.defaultWorkspace,
    ),
  );
  return archived;
}

/** Makes the first free name of `base` and its `(copy)` names in `workspace`; made here, so nothing was planted in it. */
async function makeArchiveFolder(workspace: string, base: string): Promise<string> {
  for (const name of [base, ...duplicateNames(base, true)]) {
    try {
      await fs.mkdir(path.join(workspace, name));
      return name;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }
  throw new Error("name_exists");
}
