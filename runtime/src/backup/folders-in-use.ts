// What of this instance has a folder: its workspaces, agents, Memory Spaces and
// written flows. Asked of the instance, not of the backup, so an import also
// leaves alone what the backup does not have or the operator did not tick.

import { join } from "node:path";
import { relativeWithin } from "../canon/paths.js";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { listMemorySystems } from "../knowledge/memory-systems.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { resolveUserPath } from "../utils.js";
import { agentFoldersHere } from "./agent-here.js";
import { writtenFlows } from "./flow-here.js";

type Folder = { path: string; real: string };

export type FolderInUse = {
  type: "workspace" | "agent" | "memorySystem" | "flow";
  id: string;
  /** Where it is, from the folder asked about; "" is that folder itself. */
  inside: string;
};

/** By its real path once, since a plan compares each folder with every other. */
function folderAt(path: string): Folder {
  const resolved = resolveUserPath(path);
  return { path: resolved, real: resolvePathViaExistingAncestorSync(resolved) };
}

function pathInside(base: Folder, folder: Folder): string | null {
  return (
    relativeWithin(base.path, folder.path, { realpath: false }) ??
    relativeWithin(base.real, folder.real, { realpath: false })
  );
}

/** Says what is in a folder, or has that very folder. Reads the flows of a workspace once, and only where asked. */
export function foldersInUse(): (folder: string) => FolderInUse[] {
  const rows = getOrchestrationDb().prepare("SELECT id, localPath FROM workspaces").all() as Array<{
    id: string;
    localPath: string | null;
  }>;
  const workspaces = rows.flatMap(({ id, localPath }) =>
    localPath ? [{ type: "workspace" as const, id, at: folderAt(localPath) }] : [],
  );
  const others = [
    ...agentFoldersHere().map(({ id, folder }) => ({ type: "agent" as const, id, at: folderAt(folder) })),
    ...listMemorySystems().map((row) => ({
      type: "memorySystem" as const,
      id: row.slug,
      at: folderAt(row.system_root),
    })),
  ];
  const flowsByWorkspace = new Map<string, Array<{ type: "flow"; id: string; at: Folder }>>();
  const flowsOf = (workspace: (typeof workspaces)[number]) => {
    const known = flowsByWorkspace.get(workspace.id);
    if (known) {
      return known;
    }
    const flows = writtenFlows(workspace.at.path, "flows").map(({ name, dir }) => ({
      type: "flow" as const,
      id: `${workspace.id}::${name}`,
      at: folderAt(join(workspace.at.path, dir)),
    }));
    flowsByWorkspace.set(workspace.id, flows);
    return flows;
  };
  return (folder) => {
    const base = folderAt(folder);
    const near = workspaces.filter(({ at }) => pathInside(base, at) !== null || pathInside(at, base) !== null);
    return [...workspaces, ...others, ...near.flatMap(flowsOf)].flatMap(({ type, id, at }) => {
      const inside = pathInside(base, at);
      return inside === null ? [] : [{ type, id, inside }];
    });
  };
}
