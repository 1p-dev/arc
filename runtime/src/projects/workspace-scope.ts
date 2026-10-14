/**
 * Which Workspaces and Memory Spaces may carry a Project link of their own.
 *
 * A Workspace that belongs to an agent, or that contains a Memory Space,
 * follows its owner's scope: giving it an independent Project or global link
 * would let a resource be reached through a Project its owner is not in. Only a
 * standalone Workspace, and only a shared Memory Space with no owning agent,
 * are directly linkable. The project store enforces nothing here -- membership
 * rows live in 1p.db, while the Workspace and Memory-Space rows live in the
 * orchestration store -- so this module is the one place that joins them.
 */
import path from "node:path";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";

export type ProjectWorkspaceOwnership = {
  standalone: boolean;
  memorySpaceIds: string[];
};

function comparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Classify registered Workspaces once at the project-access boundary.
 * Agent and Memory-Space containers follow their owner; only standalone
 * Workspaces may carry an independent project/global Workspace link.
 */
export function projectWorkspaceOwnershipById(): Map<string, ProjectWorkspaceOwnership> {
  const db = getOrchestrationDb();
  const workspaces = db.prepare("SELECT id, localPath, kind, agentId FROM workspaces").all() as Array<{
    id: string;
    localPath: string;
    kind: string | null;
    agentId: string | null;
  }>;
  const memories = db.prepare("SELECT slug, workspace_path FROM memory_systems").all() as Array<{
    slug: string;
    workspace_path: string;
  }>;
  const memoryIdsByPath = new Map<string, string[]>();
  for (const memory of memories) {
    const key = comparablePath(memory.workspace_path);
    const ids = memoryIdsByPath.get(key) ?? [];
    ids.push(memory.slug);
    memoryIdsByPath.set(key, ids);
  }
  return new Map(
    workspaces.map((workspace) => {
      const memorySpaceIds = memoryIdsByPath.get(comparablePath(workspace.localPath)) ?? [];
      return [
        workspace.id,
        {
          standalone:
            (workspace.kind ?? "workspace") === "workspace" && !workspace.agentId && memorySpaceIds.length === 0,
          memorySpaceIds,
        },
      ];
    }),
  );
}

export function isStandaloneProjectWorkspaceId(workspaceId: string): boolean {
  return projectWorkspaceOwnershipById().get(workspaceId)?.standalone === true;
}

/** Only shared Memory Spaces may carry their own generic Project link. */
export function isSharedProjectMemoryId(memoryId: string): boolean {
  const row = getOrchestrationDb()
    .prepare("SELECT space_kind, owner_agent_id FROM memory_systems WHERE slug = ?")
    .get(memoryId) as
    | {
        space_kind: string | null;
        owner_agent_id: string | null;
      }
    | undefined;
  return row?.space_kind === "shared" && !row.owner_agent_id;
}

export function isDirectProjectResourceLinkable(entityType: "memory" | "workspace", entityId: string): boolean {
  return entityType === "memory" ? isSharedProjectMemoryId(entityId) : isStandaloneProjectWorkspaceId(entityId);
}
