import { memoryLinkId } from "../memory-space-registry/linkable.js";
import {
  deleteGlobalLink,
  deleteProjectLink,
  getGlobalLink,
  getProjectLink,
  listGlobalLinks,
  listLinksForProject,
  listProjectsForEntity,
  resolveEntityLinks,
  setGlobalLink,
  setProjectLink,
  type GlobalLink,
  type ProjectLink,
  type ResourceAccessPolicy,
} from "./store.js";

export const MEMORY_CONNECTION_ACCESS = ["knowledge", "knowledge_write"] as const;
export type MemoryConnectionAccess = (typeof MEMORY_CONNECTION_ACCESS)[number];

export type ProjectMemoryConnection = {
  scope: "project";
  projectId: string;
  memoryId: string;
  access: MemoryConnectionAccess;
  createdAt: string;
};

export type GlobalMemoryConnection = {
  scope: "global";
  memoryId: string;
  access: MemoryConnectionAccess;
  createdAt: string;
  updatedAt: string;
};

export type ResolvedMemoryConnection = {
  memoryId: string;
  /** The higher of `projectAccess`, `inherited.access` and `globalAccess`. */
  access: MemoryConnectionAccess;
  /** Direct links only. */
  projectAccess: MemoryConnectionAccess | null;
  globalAccess: MemoryConnectionAccess | null;
  /** Projects with a direct link; never an ancestor. */
  projectIds: string[];
  global: boolean;
  /** What reaches the project from a level above (private-repo/1p/plans/projects/sections/07-project-parents.md C4). */
  inherited: {
    access: MemoryConnectionAccess;
    fromProjectId: string;
    fromProjectName: string;
    depth: number;
  } | null;
};

export type SetProjectMemoryConnectionInput = {
  projectId: string;
  memoryId: string;
  access?: MemoryConnectionAccess;
};

export type SetGlobalMemoryConnectionInput = {
  memoryId: string;
  access?: MemoryConnectionAccess;
};

export type ResolveMemoryConnectionsInput = {
  /** The project; its ancestors are walked by the project store, never supplied here. */
  projectId: string;
};

function assertMemoryConnectionAccess(value: unknown): MemoryConnectionAccess {
  if (typeof value === "string" && MEMORY_CONNECTION_ACCESS.includes(value as MemoryConnectionAccess)) {
    return value as MemoryConnectionAccess;
  }
  throw new Error("invalid_memory_connection_access");
}

function toResourceAccess(access: MemoryConnectionAccess | undefined): ResourceAccessPolicy {
  return assertMemoryConnectionAccess(access ?? "knowledge") === "knowledge_write" ? "manage" : "use";
}

function toMemoryAccess(access: ResourceAccessPolicy): MemoryConnectionAccess {
  return access === "manage" ? "knowledge_write" : "knowledge";
}

function projectConnectionFromLink(link: ProjectLink): ProjectMemoryConnection {
  return {
    scope: "project",
    projectId: link.projectId,
    memoryId: link.entityId,
    access: toMemoryAccess(link.access),
    createdAt: link.createdAt,
  };
}

function globalConnectionFromLink(link: GlobalLink): GlobalMemoryConnection {
  return {
    scope: "global",
    memoryId: link.entityId,
    access: toMemoryAccess(link.access),
    createdAt: link.createdAt,
    updatedAt: link.updatedAt,
  };
}

export function getProjectMemoryConnection(projectId: string, memoryId: string): ProjectMemoryConnection | null {
  const link = getProjectLink(projectId, "memory", memoryLinkId(memoryId));
  return link ? projectConnectionFromLink(link) : null;
}

export function listProjectMemoryConnections(projectId: string): ProjectMemoryConnection[] {
  return listLinksForProject(projectId, "memory").map(projectConnectionFromLink);
}

/** Every project the space is attached to directly, at its access. */
export function listMemoryProjectConnections(memoryIdValue: string): ProjectMemoryConnection[] {
  const memoryId = memoryLinkId(memoryIdValue);
  return listProjectsForEntity("memory", memoryId).flatMap(
    (project) => getProjectMemoryConnection(project.id, memoryId) ?? [],
  );
}

export function setProjectMemoryConnection(input: SetProjectMemoryConnectionInput): ProjectMemoryConnection {
  return projectConnectionFromLink(
    setProjectLink({
      projectId: input.projectId,
      entityType: "memory",
      entityId: memoryLinkId(input.memoryId),
      access: toResourceAccess(input.access),
    }),
  );
}

export function deleteProjectMemoryConnection(projectId: string, memoryId: string): boolean {
  return deleteProjectLink(projectId, "memory", memoryLinkId(memoryId));
}

export function getGlobalMemoryConnection(memoryId: string): GlobalMemoryConnection | null {
  const link = getGlobalLink("memory", memoryLinkId(memoryId));
  return link ? globalConnectionFromLink(link) : null;
}

export function listGlobalMemoryConnections(): GlobalMemoryConnection[] {
  return listGlobalLinks("memory").map(globalConnectionFromLink);
}

export function setGlobalMemoryConnection(input: SetGlobalMemoryConnectionInput): GlobalMemoryConnection {
  return globalConnectionFromLink(
    setGlobalLink({
      entityType: "memory",
      entityId: memoryLinkId(input.memoryId),
      access: toResourceAccess(input.access),
    }),
  );
}

export function deleteGlobalMemoryConnection(memoryId: string): boolean {
  return deleteGlobalLink("memory", memoryLinkId(memoryId));
}

export function resolveMemoryConnections(input: ResolveMemoryConnectionsInput): ResolvedMemoryConnection[] {
  return resolveEntityLinks({ projectId: input.projectId, entityType: "memory" }).map((link) => ({
    memoryId: link.entityId,
    access: toMemoryAccess(link.access),
    projectAccess: link.projectAccess ? toMemoryAccess(link.projectAccess) : null,
    globalAccess: link.globalAccess ? toMemoryAccess(link.globalAccess) : null,
    projectIds: link.projectIds,
    global: link.global,
    inherited: link.inherited ? { ...link.inherited, access: toMemoryAccess(link.inherited.access) } : null,
  }));
}
