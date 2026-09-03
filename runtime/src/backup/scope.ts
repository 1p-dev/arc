import { getContextSourceResourceSourceIds } from "../context-sources/service.js";
import { listManualFoldSources, listProjectFoldSources, type FoldSource } from "../context-sources/store.js";
import { parseProjectSkillEntityId } from "../projects/skills-store.js";
import { snapshotProjectGraph, type ProjectGraphSnapshot } from "../projects/store.js";
import { projectWorkspaceOwnershipById } from "../projects/workspace-scope.js";
import {
  SELECTION_KEY_BY_TYPE,
  isFoldProjectUuid,
  isManifestGlobalLinkEntityType,
  type EntityType,
  type ExportScope,
  type ManifestFoldSourceConnection,
  type ManifestGlobalLink,
  type ManifestMembershipV5,
  type ManifestProject,
  type ProjectEntityType,
  type Selection,
} from "./manifest.js";

const GLOBAL_TYPES = new Set<EntityType>(["skill", "systemNote"]);

export function durableFoldProjectId(source: Pick<FoldSource, "foldProjectId" | "config">): string {
  const stored = typeof source.foldProjectId === "string" ? source.foldProjectId.trim() : "";
  if (isFoldProjectUuid(stored)) {
    return stored;
  }
  const config = source.config && typeof source.config === "object" ? (source.config as Record<string, unknown>) : {};
  const legacy = typeof config.projectId === "string" ? config.projectId.trim() : "";
  return isFoldProjectUuid(legacy) ? legacy : "";
}

export const PROJECT_TYPE_BY_ENTITY_TYPE: Partial<Record<EntityType, ProjectEntityType>> = {
  agent: "agent",
  workspace: "workspace",
  memorySystem: "memory",
  job: "job",
  flow: "flow",
  scheduledTask: "scheduled_task",
  contactList: "contact_list",
};

export type ExportProjectGraph = {
  projects: Array<ManifestProject & { defaultWorkspaceSourceId: string | null }>;
  memberships: ManifestMembershipV5[];
  globalLinks: ManifestGlobalLink[];
  foldSourceConnections: ManifestFoldSourceConnection[];
};

function selectedTypes(selection: Selection): EntityType[] {
  const result: EntityType[] = [];
  for (const [type, selectionKey] of Object.entries(SELECTION_KEY_BY_TYPE) as Array<[EntityType, keyof Selection]>) {
    const value = selection[selectionKey];
    if (value === "all" || (Array.isArray(value) && value.length > 0)) {
      result.push(type);
    }
  }
  return result;
}
export function validateExportScope(scope: ExportScope, selection: Selection): void {
  const types = selectedTypes(selection);
  if (types.length === 0) {
    throw new Error("backup: selection is empty");
  }
  if (types.includes("projects")) {
    throw new Error("backup: legacy Projects snapshots cannot be created by schema v2");
  }
  if (scope.kind === "global") {
    const invalid = types.find((type) => !GLOBAL_TYPES.has(type));
    if (invalid) {
      throw new Error(`backup: ${invalid} requires a project scope`);
    }
    return;
  }
  const invalid = types.find((type) => GLOBAL_TYPES.has(type));
  if (invalid) {
    throw new Error(`backup: ${invalid} requires global scope`);
  }
  if (types.includes("flowProvider")) {
    throw new Error("backup: flow providers can only be added as flow dependencies");
  }
}

export function captureExportProjectGraph(scope: ExportScope): ExportProjectGraph {
  if (scope.kind === "global") {
    return { projects: [], memberships: [], globalLinks: [], foldSourceConnections: [] };
  }
  const snapshot: ProjectGraphSnapshot = snapshotProjectGraph(scope);
  const resourceDerivedSourceIds = getContextSourceResourceSourceIds();
  const sourceById = new Map(
    listManualFoldSources()
      .filter((source) => !resourceDerivedSourceIds.has(source.id))
      .map((source) => [source.id, source]),
  );
  const foldSourceConnections = snapshot.projects.flatMap((project) =>
    listProjectFoldSources(project.sourceId).flatMap((edge) => {
      const source = sourceById.get(edge.sourceId);
      return source ? [portableFoldSourceConnection(project.sourceId, source, edge.priority)] : [];
    }),
  );
  const projects = snapshot.projects.map((project) => ({
    ...project,
    defaultWorkspaceSourceId: project.defaultWorkspaceSourceId,
  }));
  const graph = {
    projects,
    memberships: snapshot.memberships,
    globalLinks: snapshot.globalLinks,
    foldSourceConnections,
  };
  validateDefaultWorkspaceLinks(graph);
  return graph;
}

function validateDefaultWorkspaceLinks(graph: ExportProjectGraph): void {
  const workspaceOwnership = projectWorkspaceOwnershipById();
  const workspaceMembershipByProject = new Map(
    graph.memberships
      .filter((membership) => membership.entityType === "workspace")
      .map((membership) => [`${membership.sourceProjectId}:${membership.sourceEntityId}`, membership.access]),
  );
  for (const project of graph.projects) {
    const workspaceId = project.defaultWorkspaceSourceId;
    if (!workspaceId) {
      continue;
    }
    if (workspaceOwnership.get(workspaceId)?.standalone !== true) {
      throw new Error(`backup: Project '${project.sourceId}' default Workspace is not standalone`);
    }
    if (workspaceMembershipByProject.get(`${project.sourceId}:${workspaceId}`) !== "manage") {
      throw new Error(`backup: Project '${project.sourceId}' default Workspace is not connected with manage access`);
    }
  }
}

function portableFoldSourceConnection(
  sourceProjectId: string,
  source: FoldSource,
  priority: number,
): ManifestFoldSourceConnection {
  const config = source.config && typeof source.config === "object" ? (source.config as Record<string, unknown>) : {};
  const foldProjectId = durableFoldProjectId(source);
  const foldProjectSlug = typeof config.slug === "string" ? config.slug.trim() : "";
  const sourceName = source.name.trim();
  if (!isFoldProjectUuid(foldProjectId)) {
    throw new Error(`backup: Fold source '${source.id}' has no durable project UUID`);
  }
  if (!foldProjectSlug || !sourceName) {
    throw new Error(`backup: Fold source '${source.id}' has no portable display identity`);
  }
  if (!Number.isSafeInteger(priority)) {
    throw new Error(`backup: Fold source '${source.id}' has an invalid priority`);
  }
  return { sourceProjectId, foldProjectId, foldProjectSlug, sourceName, priority };
}

export function eligibleIdsByEntityType(graph: ExportProjectGraph): Partial<Record<EntityType, Set<string>>> {
  const result: Partial<Record<EntityType, Set<string>>> = {};
  const entityTypeByProjectType = new Map<ProjectEntityType, EntityType>(
    Object.entries(PROJECT_TYPE_BY_ENTITY_TYPE).map(([entityType, projectType]) => [
      projectType,
      entityType as EntityType,
    ]),
  );
  for (const membership of graph.memberships) {
    const type = entityTypeByProjectType.get(membership.entityType);
    if (!type) {
      continue;
    }
    (result[type] ??= new Set()).add(membership.sourceEntityId);
  }
  for (const link of graph.globalLinks) {
    if (!isManifestGlobalLinkEntityType(link.entityType)) {
      continue;
    }
    const type = entityTypeByProjectType.get(link.entityType);
    if (!type) {
      continue;
    }
    (result[type] ??= new Set()).add(link.sourceEntityId);
  }
  return result;
}

export function validateSelectionAgainstProjectGraph(
  selection: Selection,
  graph: ExportProjectGraph,
): Partial<Record<EntityType, Set<string>>> {
  const eligible = eligibleIdsByEntityType(graph);
  if (Array.isArray(selection.projectSkills)) {
    const allowedProjects = new Set(graph.projects.map((project) => project.sourceId));
    for (const id of selection.projectSkills) {
      let sourceProjectId: string;
      try {
        sourceProjectId = parseProjectSkillEntityId(id).projectId;
      } catch {
        throw new Error(`backup: invalid projectSkill id '${id}'`);
      }
      if (!allowedProjects.has(sourceProjectId)) {
        throw new Error(`backup: projectSkill '${id}' is outside the selected project scope`);
      }
    }
  }
  for (const [type, selectionKey] of Object.entries(SELECTION_KEY_BY_TYPE) as Array<[EntityType, keyof Selection]>) {
    const projectType = PROJECT_TYPE_BY_ENTITY_TYPE[type];
    if (!projectType) {
      continue;
    }
    const value = selection[selectionKey];
    if (!Array.isArray(value)) {
      continue;
    }
    const allowed = eligible[type] ?? new Set<string>();
    const invalid = value.find((id) => !allowed.has(id));
    if (invalid) {
      throw new Error(`backup: ${type} '${invalid}' is outside the selected project scope`);
    }
  }
  return eligible;
}

export function filterGraphToExportedEntities(
  graph: ExportProjectGraph,
  exported: Array<{ type: EntityType; id: string }>,
  requiredProjectIds: Iterable<string> = [],
): ExportProjectGraph {
  const exportedKeys = new Set(exported.map((entity) => `${entity.type}:${entity.id}`));
  const entityTypeByProjectType = new Map<ProjectEntityType, EntityType>(
    Object.entries(PROJECT_TYPE_BY_ENTITY_TYPE).map(([entityType, projectType]) => [
      projectType,
      entityType as EntityType,
    ]),
  );
  const includedProjectIds = new Set(requiredProjectIds);
  for (const membership of graph.memberships) {
    const type = entityTypeByProjectType.get(membership.entityType);
    if (type && exportedKeys.has(`${type}:${membership.sourceEntityId}`)) {
      includedProjectIds.add(membership.sourceProjectId);
    }
  }
  for (const entity of exported) {
    if (entity.type !== "projectSkill") {
      continue;
    }
    includedProjectIds.add(parseProjectSkillEntityId(entity.id).projectId);
  }
  return {
    projects: graph.projects.filter((project) => includedProjectIds.has(project.sourceId)),
    foldSourceConnections: graph.foldSourceConnections.filter((connection) =>
      includedProjectIds.has(connection.sourceProjectId),
    ),
    globalLinks: graph.globalLinks.filter((link) => {
      if (!isManifestGlobalLinkEntityType(link.entityType)) {
        return false;
      }
      const type = entityTypeByProjectType.get(link.entityType);
      return type ? exportedKeys.has(`${type}:${link.sourceEntityId}`) : false;
    }),
    memberships: graph.memberships.filter((membership) => {
      const type = entityTypeByProjectType.get(membership.entityType);
      return (
        includedProjectIds.has(membership.sourceProjectId) &&
        (type ? exportedKeys.has(`${type}:${membership.sourceEntityId}`) : false)
      );
    }),
  };
}

/** Keep complete graph intent for a known Project subset until entity packing finishes. */
export function filterGraphToProjects(graph: ExportProjectGraph, projectIds: Iterable<string>): ExportProjectGraph {
  const included = new Set(projectIds);
  return {
    projects: graph.projects.filter((project) => included.has(project.sourceId)),
    memberships: graph.memberships.filter((membership) => included.has(membership.sourceProjectId)),
    globalLinks: graph.globalLinks,
    foldSourceConnections: graph.foldSourceConnections.filter((connection) => included.has(connection.sourceProjectId)),
  };
}
