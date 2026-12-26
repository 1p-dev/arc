// Putting back the files of an agent that is here but not in the roster: one
// whose registration is damaged, or main without one. Undoing its registration
// the way a new agent's is undone deletes them and leaves a deletion marker.

import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { agentProfilePath, clearAgentProfileCache } from "../agents/agent-registry.js";
import { agentDeletionTombstonePath, agentFilePath, clearAgentEntryFilesCache } from "../config/agent-files.js";

type FileBefore = { path: string; data: Buffer; mode: number } | { path: string; data: null };

/** A file that is there and cannot be read throws, before the import has written anything of the agent. */
function readFileBefore(path: string): FileBefore {
  try {
    return { path, data: readFileSync(path), mode: statSync(path).mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { path, data: null };
    }
    throw error;
  }
}

/** Reads the agent's files as they are now, and returns what puts them back exactly so. */
export function captureAgentFiles(agentId: string): () => void {
  const files = [agentFilePath(agentId), agentProfilePath(agentId), agentDeletionTombstonePath(agentId)].map(
    readFileBefore,
  );
  return () => {
    for (const file of files) {
      if (file.data === null) {
        rmSync(file.path, { force: true });
      } else {
        mkdirSync(dirname(file.path), { recursive: true });
        writeFileSync(file.path, file.data);
        chmodSync(file.path, file.mode);
      }
    }
    clearAgentEntryFilesCache();
    clearAgentProfileCache(agentId);
  };
}
