import { getContextSourceResourceSourceIds } from "../context-sources/service.js";
import { listManualFoldSources, listProjectFoldSources, type FoldSource } from "../context-sources/store.js";
import { listInstanceMemorySpaces } from "../memory-space-registry/registry.js";
import { listStoredConnectedMemorySpaceIds } from "../memory-space-registry/store.js";
import { searchModeCarried } from "../projects/knowledge-inheritance-rule.js";
import { parseProjectSkillEntityId } from "../projects/skills-store.js";
import { snapshotProjectGraph, type ProjectGraphSnapshot } from "../projects/store.js";
import { projectWorkspaceOwnershipById } from "../projects/workspace-scope.js";
import { INSTANCE_ENTITY_ID, INSTANCE_ENTITY_TYPE, type ExportStartRequest } from "./full-contracts.js";
import {
  SELECTION_KEY_BY_TYPE,
  isFoldProjectUuid,
  isManifestGlobalLinkEntityType,
  type EntityType,
  type ExportScope,
  type ManifestFoldSourceConnection,
  type ManifestGlobalLink,
  type ManifestKnowledgeSetting,
  type ManifestMembershipV5,
  type ManifestProject,
  type ProjectEntityType,
  type Selection,
} from "./manifest.js";

const GLOBAL_TYPES = new Set<EntityType>(["skill", "systemNote"]);

/**
 * The types an `instance` export selects: every type a packer carries, project
 * member or not, global types and flow providers included, plus the `instance`
 * singleton. The legacy V1 Projects snapshot is never created.
 */
export const INSTANCE_SCOPE_TYPES: readonly EntityType[] = (Object.keys(SELECTION_KEY_BY_TYPE) as EntityType[]).filter(
  (type) => type !== "projects",
);

/** The selection a full backup runs with: `"all"` of every type in the `instance` scope. */
export function instanceScopeSelection(): Selection {
  const selection: Selection = {};
  for (const type of INSTANCE_SCOPE_TYPES) {
    (selection as Record<string, "all">)[SELECTION_KEY_BY_TYPE[type]] = "all";
  }
  return selection;
}

/**
 * The selection keys a project-bundle export covers, matching the Backups page's
 * Projects panel (`ui/src/pages/backups/ProjectsPanel.tsx`). Teams are omitted
 * because they have no portable packer (`isCarriedMembership`).
 */
export const PROJECT_BUNDLE_BASE_SELECTION_KEYS = [
  "projectSkills",
  "agents",
  "workspaces",
  "memorySystems",
  "flows",
  "jobs",
  "scheduledTasks",
  "contactLists",
] as const satisfies readonly (keyof Selection)[];

/** Selection for exporting one or more whole projects through the same project graph as the Backups page. */
export function projectBundleSelection(options: { includeChats?: boolean } = {}): Selection {
  const selection: Selection = {};
  for (const key of PROJECT_BUNDLE_BASE_SELECTION_KEYS) {
    (selection as Record<string, "all">)[key] = "all";
  }
  if (options.includeChats !== false) {
    selection.chats = "all";
  }
  return selection;
}

/** Ids left out of a selection key that stays `"all"` (server-side select all). */
export type SelectionExclusions = NonNullable<ExportStartRequest["exclude"]>;

/**
 * Checks an export's exclusions against its selection: an exclusion is only
 * meaningful on a key whose selection is `"all"`, and the `instance` singleton
 * cannot be excluded from itself. The selection keeps `"all"`; the ids are
 * left out only when the export packs (`resolveSelection`).
 */
export function validateSelectionExclusions(selection: Selection, exclude: SelectionExclusions | undefined): void {
  const known = new Set<string>(Object.values(SELECTION_KEY_BY_TYPE));
  for (const [key, ids] of Object.entries(exclude ?? {})) {
    if (!known.has(key)) {
      throw new Error(`backup: unknown selection key '${key}' in exclude`);
    }
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
      throw new Error(`backup: exclude on '${key}' must be a list of ids`);
    }
    if (ids.length === 0) {
      continue;
    }
    if (key === "instance") {
      throw new Error("backup: the instance cannot be excluded from itself; leave it out of the selection instead");
    }
    if (selection[key as keyof Selection] !== "all") {
      throw new Error(`backup: exclude on '${key}' needs that selection to be "all"`);
    }
  }
}

/** The selection an export runs with: the request's, or everything when an `instance` export names none. */
export function exportSelectionFor(scope: ExportScope, selection: Selection | undefined): Selection {
  if (scope.kind === "instance" && (!selection || selectedTypes(selection).length === 0)) {
    return instanceScopeSelection();
  }
  return selection ?? {};
}

export function durableFoldProjectId(source: Pick<FoldSource, "foldProjectId" | "config">): string {
  const stored = typeof source.foldProjectId === "string" ? source.foldProjectId.trim() : "";
  if (isFoldProjectUuid(stored)) {
    return stored;
  }
  const config = source.config && typeof source.config === "object" ? (source.config as Record<string, unknown>) : {};
  const legacy = typeof config.projectId === "string" ? config.projectId.trim() : "";
  return isFoldProjectUuid(legacy) ? legacy : "";
}

/** The archive's entity type for each project entity type it carries; a team has none (no packer; `isCarriedMembership`). */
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
  /** Knowledge-inheritance exceptions of the graph's projects; absent means none. */
  knowledgeSettings?: ManifestKnowledgeSetting[];
  /** A full backup's connected memories, whose places travel by registry id (`import-connected-memories.ts`). */
  connectedMemories?: string[];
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
  if (scope.kind === "instance") {
    // Everything, project member or not, global types and flow providers included.
    return;
  }
  if (types.includes("instance")) {
    throw new Error("backup: the instance entity requires the instance scope");
  }
  if (scope.kind === "global") {
    const invalid = types.find((type) => !GLOBAL_TYPES.has(type));
    if (invalid) {
      throw new Error(`backup: ${invalid} requires a project scope`);
    }
    return;
  }
  if (scope.kind === "projects" && (!Array.isArray(scope.projectIds) || scope.projectIds.length === 0)) {
    throw new Error("backup: projects scope requires at least one projectId");
  }
  const invalid = types.find((type) => GLOBAL_TYPES.has(type));
  if (invalid) {
    throw new Error(`backup: ${invalid} requires global scope`);
  }
  if (types.includes("flowProvider")) {
    throw new Error("backup: flow providers can only be added as flow dependencies");
  }
}

/**
 * A project link the archive's project graph carries: every type the manifest
 * names. A team's links are not carried in this version, by either scope: a
 * single project's export does not carry teams at all, and a full backup
 * carries the `teams` and `team_members` rows through the `instance` part
 * (census) but not their project links. At the target's boot a restored team
 * with no link there lands in the Default Project, and one whose id already
 * has links there keeps them (`teams/boot.ts`). Carrying the links needs the
 * planner to key a team's link to the `instance` part and keep the team's id,
 * and the links written after the boot inserts the team rows
 * (docs/technical/subsystems/teams.md, Backups).
 */
function isCarriedMembership(
  membership: ProjectGraphSnapshot["memberships"][number],
): membership is ManifestMembershipV5 {
  return membership.entityType !== "team";
}

export function captureExportProjectGraph(scope: ExportScope): ExportProjectGraph {
  if (scope.kind === "global") {
    return { projects: [], memberships: [], globalLinks: [], foldSourceConnections: [] };
  }
  // A full backup carries every project, as the all-projects scope does.
  const snapshot: ProjectGraphSnapshot = snapshotProjectGraph(
    scope.kind === "instance" ? { kind: "allProjects" } : scope,
  );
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
  const { slugOf, connectedMemories } = portableMemoryIds(scope.kind === "instance");
  const graph = {
    projects,
    memberships: snapshot.memberships.filter(isCarriedMembership).flatMap((membership) => {
      const entityId =
        membership.entityType === "memory" ? slugOf(membership.sourceEntityId) : membership.sourceEntityId;
      return entityId ? [{ ...membership, sourceEntityId: entityId }] : [];
    }),
    globalLinks: snapshot.globalLinks.flatMap((link) => {
      const entityId = link.entityType === "memory" ? slugOf(link.sourceEntityId) : link.sourceEntityId;
      return entityId ? [{ ...link, sourceEntityId: entityId }] : [];
    }),
    foldSourceConnections,
    knowledgeSettings: portableKnowledgeSettings(snapshot, sourceById, slugOf),
    ...(connectedMemories.length > 0 ? { connectedMemories } : {}),
  };
  validateDefaultWorkspaceLinks(graph);
  return graph;
}

/**
 * A memory space in the archive's vocabulary: one of the instance's own spaces
 * by its slug, the id its packer gives it and the one a target maps (section
 * 10's registry id is this instance's own). A link written by an older build
 * still names it by its slug, and goes as it is. A connected memory's places
 * travel only in a full backup, which carries its registry row in the
 * `instance` part: by its registry id, which that row keeps on the target, and
 * listed as `connectedMemories` (operator ruling, 2026-11-20). Any other scope
 * leaves them out, since nothing there could hold them.
 */
function portableMemoryIds(fullBackup: boolean): {
  slugOf: (registryId: string) => string | null;
  connectedMemories: string[];
} {
  const slugById = new Map(listInstanceMemorySpaces().map((space): [string, string] => [space.id, space.slug]));
  // Every connected row the census carries, a memory waiting to be connected again included.
  const connected = new Set(listStoredConnectedMemorySpaceIds());
  return {
    slugOf: (registryId) =>
      slugById.get(registryId) ?? (connected.has(registryId) ? (fullBackup ? registryId : null) : registryId),
    connectedMemories: fullBackup ? [...connected] : [],
  };
}

/**
 * Knowledge settings in the archive's vocabulary. A Fold source setting names
 * the Fold project's durable UUID, as `foldSourceConnections` do, because local
 * source ids never travel; one whose source has no portable identity is left
 * out, the way its connection would be.
 */
function portableKnowledgeSettings(
  snapshot: ProjectGraphSnapshot,
  sourceById: ReadonlyMap<string, FoldSource>,
  slugOf: (registryId: string) => string | null,
): ManifestKnowledgeSetting[] {
  return snapshot.knowledgeSettings.flatMap((setting) => {
    let sourceItemId = setting.sourceItemId;
    if (setting.itemType === "memory") {
      const slug = slugOf(setting.sourceItemId);
      if (!slug) {
        return [];
      }
      sourceItemId = slug;
    }
    if (setting.itemType === "source") {
      const source = sourceById.get(setting.sourceItemId);
      const foldProjectId = source ? durableFoldProjectId(source) : "";
      if (!isFoldProjectUuid(foldProjectId)) {
        return [];
      }
      sourceItemId = foldProjectId;
    }
    return [
      {
        sourceProjectId: setting.sourceProjectId,
        itemType: setting.itemType,
        sourceItemId,
        passOn: setting.passOn,
        inheritedAccess: setting.inheritedAccess,
        ...searchModeCarried(setting.searchMode),
      },
    ];
  });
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

/**
 * The ids each type may export under a scope, or undefined when the scope sets
 * no limit: global types need no project, and the `instance` scope reaches every
 * entity whether or not a project links it. Validates an explicit selection
 * against the project graph for the project scopes.
 */
export function scopeEligibleIds(
  scope: ExportScope,
  selection: Selection,
  graph: ExportProjectGraph,
): Partial<Record<EntityType, Set<string>>> | undefined {
  if (scope.kind === "global" || scope.kind === "instance") {
    return undefined;
  }
  return validateSelectionAgainstProjectGraph(selection, graph);
}

/**
 * The projects an export keeps in its manifest whatever it packs: the scoped
 * project, or every project in a full backup (an empty project is still the
 * customer's).
 */
export function scopeRequiredProjectIds(scope: ExportScope, graph: ExportProjectGraph): string[] {
  if (scope.kind === "project") {
    return [scope.projectId];
  }
  if (scope.kind === "projects") {
    return [...scope.projectIds];
  }
  if (scope.kind === "instance") {
    return graph.projects.map((project) => project.sourceId);
  }
  return [];
}

/**
 * The ids each project-linked type may export: the members and global links of
 * the graph's projects. Every project-linked type is present, empty when no
 * project links one, because no membership means none: a Project Bundle of a
 * project without flows exports no flow (it used to export every flow on the
 * instance). An item no project links is reached only by the `instance` scope,
 * a scheduled task excepted: `exportProjectGraphFor` adds the unfiled ones to
 * the Default Project's members.
 */
export function eligibleIdsByEntityType(graph: ExportProjectGraph): Partial<Record<EntityType, Set<string>>> {
  const result: Partial<Record<EntityType, Set<string>>> = {};
  for (const type of Object.keys(PROJECT_TYPE_BY_ENTITY_TYPE) as EntityType[]) {
    result[type] = new Set();
  }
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
  // A connected memory's places travel with the `instance` part, which carries its row.
  const connected = new Set(
    exportedKeys.has(`${INSTANCE_ENTITY_TYPE}:${INSTANCE_ENTITY_ID}`) ? (graph.connectedMemories ?? []) : [],
  );
  const carried = (entityType: string, entityId: string): boolean => {
    if (entityType === "memory" && connected.has(entityId)) {
      return true;
    }
    const type = entityTypeByProjectType.get(entityType as ProjectEntityType);
    return type ? exportedKeys.has(`${type}:${entityId}`) : false;
  };
  const includedProjectIds = new Set(requiredProjectIds);
  for (const membership of graph.memberships) {
    if (carried(membership.entityType, membership.sourceEntityId)) {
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
    knowledgeSettings: (graph.knowledgeSettings ?? []).filter((setting) =>
      includedProjectIds.has(setting.sourceProjectId),
    ),
    globalLinks: graph.globalLinks.filter(
      (link) => isManifestGlobalLinkEntityType(link.entityType) && carried(link.entityType, link.sourceEntityId),
    ),
    memberships: graph.memberships.filter(
      (membership) =>
        includedProjectIds.has(membership.sourceProjectId) && carried(membership.entityType, membership.sourceEntityId),
    ),
    ...(connected.size > 0 ? { connectedMemories: [...connected] } : {}),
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
    knowledgeSettings: (graph.knowledgeSettings ?? []).filter((setting) => included.has(setting.sourceProjectId)),
    ...(graph.connectedMemories ? { connectedMemories: graph.connectedMemories } : {}),
  };
}
