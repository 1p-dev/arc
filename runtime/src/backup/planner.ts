import { parseProjectSkillEntityId, projectSkillEntityId } from "../projects/skills-store.js";
import { assertProjectId, type ResourceAccessPolicy } from "../projects/store.js";
import { chatKindOf } from "../sessions/session-key-utils.js";
import type { ImportAccountPools } from "./full-contracts.js";
import { INSTANCE_ENTITY_ID, INSTANCE_ENTITY_TYPE, type ImportChatKind } from "./full-contracts.js";
import { connectedMemoryIdsToRestore, plannedConnectedMemoryPlaces } from "./import-connected-memories.js";
import { isManifestGlobalLinkEntityType, parseDepId, validateManifestProjectIds } from "./manifest.js";
import type {
  EntityType,
  ManifestEntity,
  ManifestFoldSourceConnection,
  ManifestGlobalLink,
  ManifestMembership,
  ManifestProject,
  MasterManifestV2,
  ProjectEntityType,
} from "./manifest.js";
import { isValidOrphanAgentId } from "./orphan-agent.js";

export type ProjectMappingProposal = {
  sourceProjectId: string;
  status: "automatic" | "suggested" | "create" | "ambiguous";
  targetProjectId?: string;
  suggestedName?: string;
  candidates?: string[];
};

export type EntityImportOperation = "create" | "keep" | "overwrite" | "skip";

export type EntityImportResolution = {
  operation: EntityImportOperation;
  targetId?: string;
  linkToProjects?: boolean;
};

export type PlannedEntity = {
  sourceKey: string;
  type: EntityType;
  sourceId: string;
  targetId: string;
  operation: EntityImportOperation;
  addedBy: "selection" | "dependency";
  dependencyReason?: string;
  /** A workspace that comes without its agent, which is here and works elsewhere (`import-items-here.ts`). */
  ownerless?: true;
  /**
   * Set when the agent's pack writes only what defines the agent and its
   * skills: "definition" for one that is here, when the backup has its
   * workspace as an item and the import does not write that into its folder,
   * and "missing", only what is not there yet, for a new one whose folder is in
   * use here (`import-placements.ts`). Absent: all it carries, also when the
   * backup has no workspace item, since nothing else brings its files.
   */
  workspaceFiles?: "definition" | "missing";
  /** Comes into a folder that was gone or empty (`ItemsHere.emptied`): a file that is there by then stays. */
  onlyMissing?: true;
  /** Its folder here, worked out for the whole plan (`import-folders.ts`). Its applier writes there and nowhere else. */
  folder?: string;
  /** Folders inside it that its files leave alone, because what is there is not replaced; "" is all of it. */
  leaves?: string[];
  /** The Memory Space that is this whole folder and is not replaced, so nothing is written there. */
  heldBy?: string;
  /** Different flows here that a flow is written over. */
  replaces?: string[];
  /** Agents here that work in the same folder and are not replaced. */
  sharedWith?: string[];
  /** A workspace that is overwritten: the agents working in it that are not. Their own files and skills there stay. */
  agentsStay?: string[];
  /** The agent is one of this instance's, also with a damaged registration or none. */
  agentHere?: true;
};

export type PlannedMembership = {
  sourceProjectId: string;
  targetProjectId: string;
  entityType: ProjectEntityType;
  sourceEntityId: string;
  targetEntityId: string;
  mode: "add" | "set";
  access: ResourceAccessPolicy;
};

export type PlannedGlobalLink = ManifestGlobalLink & {
  targetEntityId: string;
};

export type TargetFoldSource = {
  sourceId: string;
  foldProjectId: string;
};

export type PlannedFoldSourceConnection = ManifestFoldSourceConnection & {
  targetProjectId: string;
  targetSourceId: string;
};

/** A source project the plan restores: mapped onto an existing project here, or created. */
export type PlannedProject = {
  sourceProjectId: string;
  targetProjectId: string;
  /** True when no project with the target id exists here yet: the apply creates it. */
  create: boolean;
  /** True when matched automatically to a single project here with the same name. */
  matchedByName?: true;
};

export type PlannedProjectDefaultWorkspace = {
  sourceProjectId: string;
  targetProjectId: string;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
};

export type ImportWarning = {
  code:
    | "missing_dependency"
    | "orphan_agent"
    | "unmapped_project"
    | "skipped_dependency"
    | "duplicate_target"
    | "fold_source_missing"
    | "fold_source_ambiguous"
    | "project_home_unlinked"
    | "contact_list_other_id"
    | "flow_provider_other_id"
    | "flow_provider_new_id"
    | "agent_files_replaced"
    | "agent_joins_folder"
    | "agent_joins_replaced"
    | "flow_replaces_other"
    | "agent_memory_taken"
    | "workspace_beside"
    | "agent_shares_folder"
    | "workspace_is_memory"
    | "agent_in_memory"
    | "agent_stays";
  entityKey?: string;
  dependencyKey?: string;
  sourceProjectId?: string;
  targetId?: string;
  foldProjectId?: string;
  foldProjectSlug?: string;
  sourceName?: string;
  candidateSourceIds?: string[];
  candidateProjects?: Array<{ id: string; name: string }>;
  /** No flow the warning is about was ever built. */
  neverBuilt?: true;
  /** Different flows here whose folder the backup's flow is written to. */
  replacedFlows?: string[];
  /** The agent and the Memory Space here that the warning is about. */
  agentName?: string;
  memoryName?: string;
  blocking: boolean;
};

export type ExcludedDependencyConflict = {
  excludedKey: string;
  requiredBy: string[];
};

export type ImportPlan = {
  projectIdMap: Record<string, string>;
  entityIdMap: Record<string, string>;
  entities: PlannedEntity[];
  /** Every source project an item the plan brings or keeps belongs to: what the apply maps or creates, and nothing else. */
  projects: PlannedProject[];
  memberships: PlannedMembership[];
  projectDefaultWorkspaces: PlannedProjectDefaultWorkspace[];
  globalLinks: PlannedGlobalLink[];
  foldSourceConnections: PlannedFoldSourceConnection[];
  /** The connected memories whose places a full restore carries, by registry id (`import-connected-memories.ts`). */
  connectedMemoryIds?: string[];
  /** Chats left out by `exceptChatKinds` (including their child chats), counted by kind; absent when none were left out. */
  excludedChatKinds?: Partial<Record<ImportChatKind, number>>;
  /** Explicitly excluded non-chat items that at least one kept item depends on; absent when none conflict. */
  excludedDependencyConflicts?: ExcludedDependencyConflict[];
  /** Declared flow schedule triggers across planned flows (covered by planDigest, switched off on merge). */
  flowScheduleCount?: number;
  /** Active jobs across planned jobs (covered by planDigest, switched off on merge). */
  activeJobCount?: number;
  /** Explicit external delivery channels across planned scheduled tasks, counted by channel (covered by planDigest). */
  scheduledTaskDeliveryChannels?: Record<string, number>;
  /** What chosen items do to who pays (`import-account-pools.ts`), here so the plan's digest covers it. */
  accountPools?: ImportAccountPools;
  warnings: ImportWarning[];
};

export type TargetProject = { id: string; name: string };

function normaliseProjectName(name: string): string {
  return name.trim().toLocaleLowerCase();
}

export function proposeProjectMappings(
  sourceProjects: ManifestProject[],
  targetProjects: TargetProject[],
  defaultProjectId: string,
): ProjectMappingProposal[] {
  assertProjectId(defaultProjectId);
  for (const source of sourceProjects) {
    assertProjectId(source.sourceId);
  }
  for (const target of targetProjects) {
    assertProjectId(target.id);
  }
  const targetById = new Map(targetProjects.map((project) => [project.id, project]));
  const targetsByName = new Map<string, TargetProject[]>();
  for (const target of targetProjects) {
    const key = normaliseProjectName(target.name);
    const matches = targetsByName.get(key) ?? [];
    matches.push(target);
    targetsByName.set(key, matches);
  }

  return sourceProjects.map((source) => {
    if (source.isDefault) {
      return {
        sourceProjectId: source.sourceId,
        status: "automatic",
        targetProjectId: defaultProjectId,
      };
    }
    if (targetById.has(source.sourceId)) {
      return {
        sourceProjectId: source.sourceId,
        status: "automatic",
        targetProjectId: source.sourceId,
      };
    }
    const sameName = targetsByName.get(normaliseProjectName(source.name)) ?? [];
    if (sameName.length === 1) {
      return {
        sourceProjectId: source.sourceId,
        status: "suggested",
        targetProjectId: sameName[0].id,
      };
    }
    if (sameName.length > 1) {
      return {
        sourceProjectId: source.sourceId,
        status: "ambiguous",
        candidates: sameName.map((project) => project.id),
      };
    }
    return {
      sourceProjectId: source.sourceId,
      status: "create",
      targetProjectId: source.sourceId,
      suggestedName: source.name,
    };
  });
}

/** The key of the `instance` singleton in a selection or a plan. */
const INSTANCE_KEY = `${INSTANCE_ENTITY_TYPE}:${INSTANCE_ENTITY_ID}`;

/** True for a key of the `instance` type, whatever its id. */
function isInstanceTypeKey(key: string): boolean {
  return key.startsWith(`${INSTANCE_ENTITY_TYPE}:`);
}

function entityKey(entity: Pick<ManifestEntity, "type" | "id">): string {
  return `${entity.type}:${entity.id}`;
}

/** The key of the item a link in the archive names. */
export function membershipEntityKey(membership: Pick<ManifestMembership, "entityType" | "sourceEntityId">): string {
  // The archive's project entity types. A `team` link is never exported; one
  // in a crafted archive keys no planned entity, so it is never applied.
  const typeByProjectType: Record<ProjectEntityType, EntityType> = {
    agent: "agent",
    workspace: "workspace",
    memory: "memorySystem",
    job: "job",
    flow: "flow",
    scheduled_task: "scheduledTask",
    contact_list: "contactList",
  };
  return `${typeByProjectType[membership.entityType]}:${membership.sourceEntityId}`;
}

export function buildImportPlan(input: {
  manifest: MasterManifestV2;
  selectedEntityKeys?: string[];
  exceptEntityKeys?: readonly string[];
  exceptChatKinds?: readonly ImportChatKind[];
  projectIdMap: Record<string, string>;
  resolutions?: Record<string, EntityImportResolution>;
  existingEntityIdByKey?: Record<string, string>;
  liveDependencyIdByKey?: Record<string, string>;
  targetFoldSources?: TargetFoldSource[];
  /** Ids of the projects that exist here; a mapped target not among them is created. Absent: every target exists. */
  liveProjectIds?: ReadonlySet<string>;
  /** The names this instance's own memory spaces answer to, lower-cased, which no connected memory's places take. */
  instanceSpaceNames?: ReadonlySet<string>;
  /** Source project ids matched automatically to a single project here with the same name. */
  matchedByNameProjectIds?: ReadonlySet<string>;
  /** Source projects left unmapped because two or more projects here share their name. */
  ambiguousProjects?: ReadonlyMap<string, { sourceName: string; candidates: Array<{ id: string; name: string }> }>;
  /** Keys that were present in the archive manifest but dropped as unrestorable/corrupt: never treated as soft orphan agents. */
  unrestorableKeys?: ReadonlySet<string>;
  /** Agent ids known anywhere on the target Arc (roster, harness, profile, session layer): never treated as soft orphans. */
  knownTargetAgentIds?: ReadonlySet<string>;
}): ImportPlan {
  validateManifestProjectIds(input.manifest);
  for (const [sourceProjectId, targetProjectId] of Object.entries(input.projectIdMap)) {
    assertProjectId(sourceProjectId);
    assertProjectId(targetProjectId);
  }
  const entityByKey = new Map(input.manifest.entities.map((entity) => [entityKey(entity), entity]));
  const selected = input.selectedEntityKeys ?? [...entityByKey.keys()];

  // Chats left out by kind or by explicit `except`, plus every descendant child
  // chat reachable through their `chat:*` dependencies (`pack-chats.ts` records
  // child chats as deps). `excludedChatKinds` counts only kind-filtered chats so
  // explicit `except` chats are tracked separately without double-counting.
  const exceptKindsSet = new Set(input.exceptChatKinds ?? []);
  const kindExcludedChatKeys = new Set<string>();
  const excludedChatKeys = new Set<string>();
  const excludedChatKinds: Partial<Record<ImportChatKind, number>> = {};
  if (exceptKindsSet.size > 0) {
    const queue: string[] = [];
    for (const [key, entity] of entityByKey) {
      if (entity.type === "chat" && exceptKindsSet.has(chatKindOf(entity.id))) {
        kindExcludedChatKeys.add(key);
        excludedChatKeys.add(key);
        queue.push(key);
      }
    }
    while (queue.length > 0) {
      const currentKey = queue.pop()!;
      const current = entityByKey.get(currentKey);
      for (const dependency of current?.deps ?? []) {
        if (!dependency.startsWith("chat:") || kindExcludedChatKeys.has(dependency)) {
          continue;
        }
        if (entityByKey.has(dependency)) {
          kindExcludedChatKeys.add(dependency);
          excludedChatKeys.add(dependency);
          queue.push(dependency);
        }
      }
    }
    if (kindExcludedChatKeys.size > 0) {
      // Count only chats that would otherwise have been brought in (selected or
      // child chats of a selected chat), so unselected archive chats are not
      // reported as left out by kind.
      const reachableChats = new Set<string>();
      const chatQueue: string[] = [];
      for (const key of selected) {
        const entity = entityByKey.get(key);
        if (entity?.type === "chat" && !reachableChats.has(key)) {
          reachableChats.add(key);
          chatQueue.push(key);
        }
      }
      while (chatQueue.length > 0) {
        const currentKey = chatQueue.pop()!;
        const current = entityByKey.get(currentKey);
        for (const dependency of current?.deps ?? []) {
          if (!dependency.startsWith("chat:") || reachableChats.has(dependency)) {
            continue;
          }
          if (entityByKey.has(dependency)) {
            reachableChats.add(dependency);
            chatQueue.push(dependency);
          }
        }
      }
      for (const key of kindExcludedChatKeys) {
        if (!reachableChats.has(key)) {
          continue;
        }
        const entity = entityByKey.get(key);
        if (entity?.type === "chat") {
          const kind = chatKindOf(entity.id);
          excludedChatKinds[kind] = (excludedChatKinds[kind] ?? 0) + 1;
        }
      }
    }
  }
  const explicitExceptNonChatKeys = new Set<string>();
  const explicitChatQueue: string[] = [];
  for (const key of input.exceptEntityKeys ?? []) {
    const entity = entityByKey.get(key);
    if (!entity || isInstanceTypeKey(key)) {
      continue;
    }
    if (entity.type === "chat") {
      if (!excludedChatKeys.has(key)) {
        excludedChatKeys.add(key);
        explicitChatQueue.push(key);
      }
    } else {
      explicitExceptNonChatKeys.add(key);
    }
  }
  while (explicitChatQueue.length > 0) {
    const currentKey = explicitChatQueue.pop()!;
    const current = entityByKey.get(currentKey);
    for (const dependency of current?.deps ?? []) {
      if (!dependency.startsWith("chat:") || excludedChatKeys.has(dependency)) {
        continue;
      }
      if (entityByKey.has(dependency)) {
        excludedChatKeys.add(dependency);
        explicitChatQueue.push(dependency);
      }
    }
  }

  const included = new Set<string>();
  const dependencyReasons = new Map<string, string>();
  const excludedDepRequiredBy = new Map<string, Set<string>>();
  const warnings: ImportWarning[] = [];

  const visit = (key: string, requiredBy?: string): void => {
    if (included.has(key) || excludedChatKeys.has(key)) {
      return;
    }
    // The `instance` part makes an import a full restore, which only the
    // operator's own selection may ask for; a dependency never brings it in,
    // nor any other entity of its type a hand-made archive may carry.
    if (requiredBy !== undefined && isInstanceTypeKey(key) && !selected.includes(key)) {
      return;
    }
    // An explicitly left-out non-chat item is never pulled back in silently;
    // record every kept item that depends on it so planning refuses cleanly.
    if (requiredBy !== undefined && explicitExceptNonChatKeys.has(key)) {
      const callers = excludedDepRequiredBy.get(key) ?? new Set<string>();
      callers.add(requiredBy);
      excludedDepRequiredBy.set(key, callers);
      return;
    }
    const entity = entityByKey.get(key);
    if (!entity) {
      if (!input.liveDependencyIdByKey?.[key]) {
        const parsed = parseDepId(key);
        const isOrphanAgent =
          parsed?.type === "agent" &&
          isValidOrphanAgentId(parsed.id) &&
          !input.unrestorableKeys?.has(key) &&
          !input.knownTargetAgentIds?.has(parsed.id);
        warnings.push({
          code: isOrphanAgent ? "orphan_agent" : "missing_dependency",
          entityKey: requiredBy,
          dependencyKey: key,
          blocking: !isOrphanAgent,
        });
      }
      return;
    }
    included.add(key);
    if (requiredBy && !selected.includes(key)) {
      dependencyReasons.set(key, `required by ${requiredBy}`);
    }
    for (const dependency of entity.deps) {
      visit(dependency, key);
    }
  };
  for (const key of selected) {
    if (!entityByKey.has(key)) {
      throw new Error(`selected entity not found in archive: ${key}`);
    }
    if (excludedChatKeys.has(key)) {
      continue;
    }
    visit(key);
  }

  // A Project default is part of the Project container, not an independent
  // optional link. Include it whenever any restored content touches that
  // Project so the target can resolve the reviewed Workspace mapping rather
  // than retaining a source UUID or ending up without a usable default.
  const touchedProjectIds = new Set<string>();
  for (const membership of input.manifest.memberships) {
    if (included.has(membershipEntityKey(membership))) {
      touchedProjectIds.add(membership.sourceProjectId);
    }
  }
  for (const key of included) {
    const entity = entityByKey.get(key);
    if (entity?.type === "projectSkill") {
      touchedProjectIds.add(parseProjectSkillEntityId(entity.id).projectId);
    }
  }
  for (const project of input.manifest.projects) {
    if (!touchedProjectIds.has(project.sourceId) || !project.defaultWorkspaceSourceId) {
      continue;
    }
    visit(`workspace:${project.defaultWorkspaceSourceId}`, `the project ${project.name.trim() || project.sourceId}`);
  }

  // Apply dependencies before their dependants. Archive order is intentionally
  // not trusted because selection and dependency closure can span zip parts.
  const orderedKeys: string[] = [];
  const ordering = new Set<string>();
  const ordered = new Set<string>();
  const appendInDependencyOrder = (key: string): void => {
    if (ordered.has(key)) {
      return;
    }
    if (ordering.has(key)) {
      return;
    } // tolerate legacy cyclic metadata deterministically
    ordering.add(key);
    const entity = entityByKey.get(key);
    for (const dependency of entity?.deps ?? []) {
      if (included.has(dependency)) {
        appendInDependencyOrder(dependency);
      }
    }
    ordering.delete(key);
    ordered.add(key);
    orderedKeys.push(key);
  };
  for (const entity of input.manifest.entities) {
    const key = entityKey(entity);
    if (included.has(key)) {
      appendInDependencyOrder(key);
    }
  }

  const entities: PlannedEntity[] = [];
  const entityIdMap: Record<string, string> = { ...input.liveDependencyIdByKey };
  for (const key of orderedKeys) {
    const entity = entityByKey.get(key)!;
    const existingId = input.existingEntityIdByKey?.[key];
    let defaultTargetId = entity.id;
    if (entity.type === "projectSkill") {
      const source = parseProjectSkillEntityId(entity.id);
      const targetProjectId = input.projectIdMap[source.projectId];
      if (!targetProjectId) {
        const ambiguous = input.ambiguousProjects?.get(source.projectId);
        warnings.push({
          code: "unmapped_project",
          sourceProjectId: source.projectId,
          entityKey: key,
          ...(ambiguous ? { sourceName: ambiguous.sourceName, candidateProjects: ambiguous.candidates } : {}),
          blocking: true,
        });
      } else {
        defaultTargetId = projectSkillEntityId({ ...source, projectId: targetProjectId });
      }
    }
    const resolution = input.resolutions?.[key] ?? {
      operation: existingId ? "keep" : "create",
      targetId: existingId ?? defaultTargetId,
    };
    const targetId = resolution.targetId ?? existingId ?? defaultTargetId;
    entityIdMap[key] = targetId;
    entities.push({
      sourceKey: key,
      type: entity.type,
      sourceId: entity.id,
      targetId,
      operation: resolution.operation,
      addedBy: dependencyReasons.has(key) ? "dependency" : "selection",
      ...(dependencyReasons.has(key) ? { dependencyReason: dependencyReasons.get(key) } : {}),
    });
  }

  const projectSkillWriterByTarget = new Map<string, string>();
  for (const entity of entities) {
    if (entity.type !== "projectSkill" || (entity.operation !== "create" && entity.operation !== "overwrite")) {
      continue;
    }
    const priorSourceKey = projectSkillWriterByTarget.get(entity.targetId);
    if (priorSourceKey && priorSourceKey !== entity.sourceKey) {
      warnings.push({
        code: "duplicate_target",
        entityKey: entity.sourceKey,
        dependencyKey: priorSourceKey,
        targetId: entity.targetId,
        blocking: true,
      });
      continue;
    }
    projectSkillWriterByTarget.set(entity.targetId, entity.sourceKey);
  }

  const plannedByKey = new Map(entities.map((entity) => [entity.sourceKey, entity]));
  for (const entity of entities) {
    if (entity.operation === "skip") {
      continue;
    }
    const source = entityByKey.get(entity.sourceKey)!;
    for (const dependency of source.deps) {
      const plannedDependency = plannedByKey.get(dependency);
      if (plannedDependency?.operation === "skip") {
        warnings.push({
          code: "skipped_dependency",
          entityKey: entity.sourceKey,
          dependencyKey: dependency,
          blocking: true,
        });
      }
    }
  }

  // The projects the plan restores: each one an item it brings or keeps
  // belongs to. Keeping an item that is already here does not link it to the
  // project (that is "add to project"), but the project itself still comes:
  // a project the review promises is a project the apply creates.
  const restoredProjectIds = new Set<string>();
  for (const membership of input.manifest.memberships) {
    const planned = plannedByKey.get(membershipEntityKey(membership));
    if (planned && planned.operation !== "skip") {
      restoredProjectIds.add(membership.sourceProjectId);
    }
  }
  for (const entity of entities) {
    if (entity.type === "projectSkill" && entity.operation !== "skip") {
      restoredProjectIds.add(parseProjectSkillEntityId(entity.sourceId).projectId);
    }
  }
  const createsProject = (sourceProjectId: string): boolean => {
    const targetProjectId = input.projectIdMap[sourceProjectId];
    return (
      restoredProjectIds.has(sourceProjectId) &&
      targetProjectId !== undefined &&
      input.liveProjectIds !== undefined &&
      !input.liveProjectIds.has(targetProjectId)
    );
  };
  /**
   * A created project's own default Workspace, already here under its own id,
   * is part of the project rather than an optional link: it is linked whatever
   * "add to project" says. One the operator mapped onto another Workspace
   * here is linked only when they ask, since that grants the new project
   * manage access to a Workspace of theirs.
   */
  const defaultWorkspaceOfCreatedProject = (membership: ManifestMembership, planned: PlannedEntity): boolean =>
    membership.entityType === "workspace" &&
    membership.access === "manage" &&
    planned.targetId === membership.sourceEntityId &&
    createsProject(membership.sourceProjectId) &&
    input.manifest.projects.some(
      (project) =>
        project.sourceId === membership.sourceProjectId &&
        project.defaultWorkspaceSourceId === membership.sourceEntityId,
    );

  const memberships: PlannedMembership[] = [];
  for (const membership of input.manifest.memberships) {
    const key = membershipEntityKey(membership);
    const planned = plannedByKey.get(key);
    if (!planned || planned.operation === "skip") {
      continue;
    }
    const targetProjectId = input.projectIdMap[membership.sourceProjectId];
    if (!targetProjectId) {
      const ambiguous = input.ambiguousProjects?.get(membership.sourceProjectId);
      warnings.push({
        code: "unmapped_project",
        sourceProjectId: membership.sourceProjectId,
        entityKey: key,
        ...(ambiguous ? { sourceName: ambiguous.sourceName, candidateProjects: ambiguous.candidates } : {}),
        blocking: true,
      });
      continue;
    }
    const resolution = input.resolutions?.[key];
    const linkToProjects =
      (resolution?.linkToProjects ?? planned.operation === "create") ||
      defaultWorkspaceOfCreatedProject(membership, planned);
    if (!linkToProjects) {
      continue;
    }
    memberships.push({
      sourceProjectId: membership.sourceProjectId,
      targetProjectId,
      entityType: membership.entityType,
      sourceEntityId: membership.sourceEntityId,
      targetEntityId: planned.targetId,
      mode: planned.operation === "create" ? "set" : "add",
      access: membership.access ?? "use",
    });
  }

  // A connected memory's places, which key to the `instance` part rather than to an entity of their own.
  const instancePlan = plannedByKey.get(INSTANCE_KEY);
  const connectedMemoryIds = connectedMemoryIdsToRestore(
    input.manifest,
    instancePlan !== undefined && instancePlan.operation !== "skip",
    input.instanceSpaceNames,
  );
  const connectedPlaces = plannedConnectedMemoryPlaces(input.manifest, connectedMemoryIds, input.projectIdMap);
  memberships.push(...connectedPlaces.memberships);
  for (const membership of connectedPlaces.memberships) {
    restoredProjectIds.add(membership.sourceProjectId);
  }

  const plannedGlobalByTarget = new Map<string, PlannedGlobalLink>();
  for (const link of connectedPlaces.globalLinks) {
    plannedGlobalByTarget.set(`${link.entityType}:${link.targetEntityId}`, link);
  }
  for (const link of input.manifest.globalLinks ?? []) {
    // Actual imports reject malformed V5 manifests before planning. Keep this
    // pure planner fail-closed as well because it is also used directly by
    // previews and tests.
    if (!isManifestGlobalLinkEntityType(link.entityType)) {
      continue;
    }
    const key = membershipEntityKey(link);
    const planned = plannedByKey.get(key);
    if (!planned || planned.operation === "skip") {
      continue;
    }
    const resolution = input.resolutions?.[key];
    const linkToProjects = resolution?.linkToProjects ?? planned.operation === "create";
    if (!linkToProjects) {
      continue;
    }
    const targetKey = `${link.entityType}:${planned.targetId}`;
    const current = plannedGlobalByTarget.get(targetKey);
    if (!current || link.access === "manage") {
      plannedGlobalByTarget.set(targetKey, { ...link, targetEntityId: planned.targetId });
    }
  }

  const projectDefaultWorkspaces: PlannedProjectDefaultWorkspace[] = [];
  for (const project of input.manifest.projects) {
    const sourceWorkspaceId = project.defaultWorkspaceSourceId;
    if (!sourceWorkspaceId) {
      continue;
    }
    const targetProjectId = input.projectIdMap[project.sourceId];
    const workspace = plannedByKey.get(`workspace:${sourceWorkspaceId}`);
    const membership = memberships.find(
      (candidate) =>
        candidate.sourceProjectId === project.sourceId &&
        candidate.entityType === "workspace" &&
        candidate.sourceEntityId === sourceWorkspaceId &&
        candidate.access === "manage",
    );
    if (!targetProjectId || !workspace || workspace.operation === "skip" || !membership) {
      continue;
    }
    projectDefaultWorkspaces.push({
      sourceProjectId: project.sourceId,
      targetProjectId,
      sourceWorkspaceId,
      targetWorkspaceId: workspace.targetId,
    });
  }

  // A project the apply creates from a backup that names its home Workspace
  // (schema 6 and later) must get that home through a manage link. When the
  // home is one already here that is not added to the project (mapped onto
  // another Workspace, say), the apply would refuse it, so the review says so
  // first: a blocking item, never an implicit grant of manage access.
  if (input.manifest.schemaVersion >= 6) {
    for (const project of input.manifest.projects) {
      const homeId = project.defaultWorkspaceSourceId;
      if (
        !homeId ||
        !createsProject(project.sourceId) ||
        projectDefaultWorkspaces.some((planned) => planned.sourceProjectId === project.sourceId)
      ) {
        continue;
      }
      const home = plannedByKey.get(`workspace:${homeId}`);
      warnings.push({
        code: "project_home_unlinked",
        sourceProjectId: project.sourceId,
        entityKey: `workspace:${homeId}`,
        ...(home ? { targetId: home.targetId } : {}),
        blocking: true,
      });
    }
  }

  const targetSourcesByFoldProjectId = new Map<string, TargetFoldSource[]>();
  for (const source of input.targetFoldSources ?? []) {
    const key = source.foldProjectId.toLocaleLowerCase();
    const sources = targetSourcesByFoldProjectId.get(key) ?? [];
    sources.push(source);
    targetSourcesByFoldProjectId.set(key, sources);
  }
  const plannedFoldSourceByTarget = new Map<string, PlannedFoldSourceConnection>();
  for (const connection of input.manifest.foldSourceConnections ?? []) {
    if (!touchedProjectIds.has(connection.sourceProjectId)) {
      continue;
    }
    const targetProjectId = input.projectIdMap[connection.sourceProjectId];
    if (!targetProjectId) {
      const ambiguous = input.ambiguousProjects?.get(connection.sourceProjectId);
      warnings.push({
        code: "unmapped_project",
        sourceProjectId: connection.sourceProjectId,
        foldProjectId: connection.foldProjectId,
        foldProjectSlug: connection.foldProjectSlug,
        sourceName: connection.sourceName,
        ...(ambiguous ? { candidateProjects: ambiguous.candidates } : {}),
        blocking: true,
      });
      continue;
    }
    const candidates = targetSourcesByFoldProjectId.get(connection.foldProjectId.toLocaleLowerCase()) ?? [];
    if (candidates.length === 0) {
      warnings.push({
        code: "fold_source_missing",
        sourceProjectId: connection.sourceProjectId,
        foldProjectId: connection.foldProjectId,
        foldProjectSlug: connection.foldProjectSlug,
        sourceName: connection.sourceName,
        blocking: false,
      });
      continue;
    }
    if (candidates.length > 1) {
      warnings.push({
        code: "fold_source_ambiguous",
        sourceProjectId: connection.sourceProjectId,
        foldProjectId: connection.foldProjectId,
        foldProjectSlug: connection.foldProjectSlug,
        sourceName: connection.sourceName,
        candidateSourceIds: candidates.map((candidate) => candidate.sourceId),
        blocking: false,
      });
      continue;
    }
    const planned = {
      ...connection,
      targetProjectId,
      targetSourceId: candidates[0].sourceId,
    };
    const key = `${targetProjectId}:${planned.targetSourceId}`;
    const current = plannedFoldSourceByTarget.get(key);
    if (!current || planned.priority > current.priority) {
      plannedFoldSourceByTarget.set(key, planned);
    }
  }

  for (const connection of plannedFoldSourceByTarget.values()) {
    restoredProjectIds.add(connection.sourceProjectId);
  }
  const projects: PlannedProject[] = input.manifest.projects.flatMap((project) => {
    const targetProjectId = input.projectIdMap[project.sourceId];
    if (!restoredProjectIds.has(project.sourceId) || !targetProjectId) {
      return [];
    }
    const create = input.liveProjectIds !== undefined && !input.liveProjectIds.has(targetProjectId);
    const matchedByName = !create && input.matchedByNameProjectIds?.has(project.sourceId) === true;
    return [
      {
        sourceProjectId: project.sourceId,
        targetProjectId,
        create,
        ...(matchedByName ? { matchedByName: true as const } : {}),
      },
    ];
  });

  const excludedDependencyConflicts: ExcludedDependencyConflict[] = [...excludedDepRequiredBy.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([excludedKey, requiredBy]) => ({
      excludedKey,
      requiredBy: [...requiredBy].toSorted(),
    }));

  return {
    projectIdMap: { ...input.projectIdMap },
    entityIdMap,
    entities,
    projects,
    memberships,
    projectDefaultWorkspaces,
    globalLinks: [...plannedGlobalByTarget.values()],
    foldSourceConnections: [...plannedFoldSourceByTarget.values()],
    ...(connectedMemoryIds.size > 0 ? { connectedMemoryIds: [...connectedMemoryIds] } : {}),
    ...(Object.keys(excludedChatKinds).length > 0 ? { excludedChatKinds } : {}),
    ...(excludedDependencyConflicts.length > 0 ? { excludedDependencyConflicts } : {}),
    warnings,
  };
}
