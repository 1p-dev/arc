/**
 * The project scope and source policy behind `context_search`.
 *
 * One snapshot of what a project may search -- its Memory Spaces, standalone
 * Workspaces, sources, flows, agents, jobs and chats -- built once per call and
 * reused by every entity-backed provider, plus the resolution of that snapshot
 * against the pure source policy. Split out of `tools/context-search.ts` so the
 * three callers that use `context_search` as a SERVICE rather than as a tool
 * (the context-connections wiring, the Memory Space provider and the
 * memory-systems RPCs) can bind it without the provider fan-out, its formatting
 * and its flow dependencies. Bodies are verbatim.
 *
 * `projectScopeIncludesRuntimeHit` deliberately stays with the tool: it is
 * typed on `FlowRuntimeHit`, which is flowdown's (chunk 17).
 */

import { sessionIndexProjectMembershipSet } from "../chat-catalog/session-index.js";
import {
  getContextSourceResourceBindings,
  getProjectDirectSourceIds,
  getProjectEffectiveSourceBindings,
  type ContextSource,
  type ContextSourceProjectResourceScope,
  type ContextSourceResourceSnapshot,
} from "../context-sources/service.js";
import {
  resolveEffectiveContextSources,
  type ContextProjectRelation,
  type ContextSourcePolicySource,
  type ContextSourceSelection,
  type EffectiveContextProjectScope,
  type EffectiveContextSources,
  type ProjectContextSourceBinding,
} from "../knowledge/context-source-resolver.js";
import { foldEndpointKey, listInstanceFoldEndpoints } from "../knowledge/fold-instance-endpoints.js";
import {
  memorySystemScopePoliciesFromConnections,
  resolveMemorySystemScopePolicies,
} from "../knowledge/memory-system-access-store.js";
import { readNamedOnlyMemoryIds } from "../memory-space-registry/repository-search.js";
import { readNamedOnlyItemIds } from "../projects/knowledge-inheritance.js";
import { resolveMemoryConnections } from "../projects/memory-connections.js";
import {
  flowProjectEntityId,
  listGlobalLinks,
  projectMembershipSet,
  resolveEntityLinks,
  type ResolvedEntityLink,
} from "../projects/store.js";
import { projectWorkspaceOwnershipById } from "../projects/workspace-scope.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { getAgentWorkspaceIdSync } from "../workspaces/manager.js";
import type { ProjectSearchMembership } from "./project-membership.js";

/**
 * Max dynamic (Fold) sources one search fans out to. Every Fold source is one
 * remote request per query per call against a ~0.2-CPU container; 10 covers a
 * chat's automatic memory plus the repositories a job names in `repos`.
 * Pinned `sources:[...]` or `repos:[...]` beyond this fail fast; resolved lists
 * are trimmed by priority with a warning (resource links union in at search
 * time, outside the agent's control -- erroring mid-task would teach
 * retry-thrash, not source hygiene).
 */
export const MAX_SEARCH_SOURCES = 10;

/**
 * Ceiling on a project's automatic standalone Fold connections (split from
 * `MAX_SEARCH_SOURCES` when per-search fan-out grew to 10 for `repos`).
 */
export const MAX_PROJECT_AUTOMATIC_SOURCES = 8;

export type ProjectContextSearchScope = ProjectSearchMembership & {
  projectId: string;
  flows: Set<string>;
  memories: Set<string>;
  /** The project's own source connections: management only, never searched. */
  directFoldSourceIds: string[];
  /** Own connections first, then those inherited from above by depth: the search input. */
  projectSourceBindings: ProjectContextSourceBinding[];
  memoryRelations: Map<string, ContextProjectRelation>;
  memoryPolicies: ReturnType<typeof memorySystemScopePoliciesFromConnections>;
  workspaceRelations: Map<string, ContextProjectRelation>;
  workspaceConnections: NonNullable<ContextSourceProjectResourceScope["workspaceConnections"]>;
  ownedWorkspaceIds: Set<string>;
  memoryInheritedDepths: Map<string, number>;
  workspaceInheritedDepths: Map<string, number>;
  /** Connections this project, or a level above, set to be searched only when named. */
  namedOnly?: NonNullable<EffectiveContextProjectScope["namedOnly"]>;
};

/** Resource scope is always available, even when a session has no project.
 * Project-only edges then fail closed, whilst global resources and the
 * caller's canonical primary Memory/Workspace remain resolvable. A project's
 * ancestors are walked by the project store; no caller hands them in. */
export function buildContextSearchResourceScope(
  projectId?: string,
  agentId?: string,
): ContextSourceProjectResourceScope {
  // `direct` for the project's own link, `inherited` for one reached only from
  // a project above it (with its depth), nothing for a Global-only link.
  const relationFor = (connection: {
    projectIds: readonly string[];
    inherited: { depth: number } | null;
  }): ContextProjectRelation | null => {
    if (projectId && connection.projectIds.includes(projectId)) {
      return "direct";
    }
    return connection.inherited ? "inherited" : null;
  };
  const memoryRelations = new Map<string, ContextProjectRelation>();
  const memoryInheritedDepths = new Map<string, number>();
  let memoryPolicies: ReturnType<typeof resolveMemorySystemScopePolicies>;
  try {
    if (projectId) {
      const connections = resolveMemoryConnections({ projectId });
      memoryPolicies = memorySystemScopePoliciesFromConnections(connections);
      for (const connection of connections) {
        const relation = relationFor(connection);
        if (relation) {
          memoryRelations.set(connection.memoryId, relation);
        }
        if (relation === "inherited" && connection.inherited) {
          memoryInheritedDepths.set(connection.memoryId, connection.inherited.depth);
        }
      }
    } else {
      memoryPolicies = resolveMemorySystemScopePolicies();
    }
  } catch {
    memoryPolicies = new Map();
  }

  const workspaceRelations = new Map<string, ContextProjectRelation>();
  const workspaceInheritedDepths = new Map<string, number>();
  let workspaceConnectionList: ResolvedEntityLink[] = [];
  try {
    if (projectId) {
      workspaceConnectionList = resolveEntityLinks({
        projectId,
        entityType: "workspace",
      });
    } else {
      workspaceConnectionList = listGlobalLinks("workspace").map((link) => ({
        entityType: "workspace",
        entityId: link.entityId,
        access: link.access,
        projectAccess: null,
        globalAccess: link.access,
        projectIds: [],
        global: true,
        inherited: null,
      }));
    }
    if (workspaceConnectionList.length > 0) {
      const ownershipById = projectWorkspaceOwnershipById();
      workspaceConnectionList = workspaceConnectionList.filter(
        (connection) => ownershipById.get(connection.entityId)?.standalone === true,
      );
    }
    for (const connection of workspaceConnectionList) {
      const relation = relationFor(connection);
      if (relation) {
        workspaceRelations.set(connection.entityId, relation);
      }
      if (relation === "inherited" && connection.inherited) {
        workspaceInheritedDepths.set(connection.entityId, connection.inherited.depth);
      }
    }
  } catch {
    workspaceConnectionList = [];
  }

  const ownedWorkspaceIds = new Set<string>();
  if (agentId) {
    try {
      const ownWorkspaceId = getAgentWorkspaceIdSync(agentId);
      if (ownWorkspaceId) {
        ownedWorkspaceIds.add(ownWorkspaceId);
      }
    } catch {
      // Missing workspace state does not widen access to any other Workspace.
    }
  }

  return {
    memoryRelations,
    memoryPolicies,
    workspaceRelations,
    workspaceConnections: new Map(workspaceConnectionList.map((connection) => [connection.entityId, connection])),
    ownedWorkspaceIds,
    memoryInheritedDepths,
    workspaceInheritedDepths,
  };
}

/** Resolve the current chat's project once, then reuse the same membership
 * snapshot across every entity-backed provider in a context_search call. */
export function buildProjectContextSearchScope(projectId: string, agentId?: string): ProjectContextSearchScope {
  const agents = projectMembershipSet(projectId, "agent");
  const resourceScope = buildContextSearchResourceScope(projectId, agentId);
  const memories = new Set(resourceScope.memoryPolicies?.keys() ?? []);
  const workspaces = new Set(resourceScope.workspaceConnections?.keys() ?? []);
  for (const workspaceId of resourceScope.ownedWorkspaceIds ?? []) {
    workspaces.add(workspaceId);
  }

  return {
    projectId,
    agents,
    workspaces,
    jobs: projectMembershipSet(projectId, "job"),
    sessions: sessionIndexProjectMembershipSet(projectId),
    flows: projectMembershipSet(projectId, "flow"),
    memories,
    // search-scope-allow: the membership half of the resolver's INPUT. It is
    // carried, not decided on: `resolveContextSearchSources` below is the only
    // reader, and it hands the list to the policy that applies ownership.
    directFoldSourceIds: getProjectDirectSourceIds(projectId),
    // search-scope-allow: the same input with the sources inherited from the
    // levels above appended, nearest first; read only by the hand-off below.
    projectSourceBindings: getProjectEffectiveSourceBindings(projectId),
    memoryRelations: new Map(resourceScope.memoryRelations),
    memoryPolicies: new Map(resourceScope.memoryPolicies ?? []),
    workspaceRelations: new Map(resourceScope.workspaceRelations),
    workspaceConnections: new Map(resourceScope.workspaceConnections ?? []),
    ownedWorkspaceIds: new Set(resourceScope.ownedWorkspaceIds ?? []),
    memoryInheritedDepths: new Map(resourceScope.memoryInheritedDepths ?? []),
    workspaceInheritedDepths: new Map(resourceScope.workspaceInheritedDepths ?? []),
    namedOnly: readNamedOnly(projectId),
  };
}

/**
 * The project's "search only when named" settings, read once per call. A
 * failed read is logged nowhere and treated as none: the setting only ever
 * narrows the automatic fan-out, so falling back to automatic is the old
 * behaviour, never a widening of access.
 */
function readNamedOnly(projectId: string): NonNullable<EffectiveContextProjectScope["namedOnly"]> {
  try {
    return {
      memories: readNamedOnlyMemoryIds(projectId),
      workspaces: readNamedOnlyItemIds(projectId, "workspace"),
      sources: readNamedOnlyItemIds(projectId, "source"),
    };
  } catch {
    return { memories: new Set(), workspaces: new Set(), sources: new Set() };
  }
}

/** Narrow a project scope to the resource-scope shape the source policy takes.
 *  Exported (it was module-private before the split) for the fan-out, which
 *  builds the same snapshot for a call that carries no project. */
export function contextSourceResourceScope(projectScope: ProjectContextSearchScope): ContextSourceProjectResourceScope {
  return {
    memoryRelations: projectScope.memoryRelations,
    memoryPolicies: projectScope.memoryPolicies,
    workspaceRelations: projectScope.workspaceRelations,
    workspaceConnections: projectScope.workspaceConnections,
    ownedWorkspaceIds: projectScope.ownedWorkspaceIds,
    memoryInheritedDepths: projectScope.memoryInheritedDepths,
    workspaceInheritedDepths: projectScope.workspaceInheritedDepths,
  };
}

/**
 * The facts the source policy classifies a registered source by.
 *
 * Three of them are stored on the row (`isManual`, the endpoint, and whether
 * its Fold project still exists) and one is a property of this instance's
 * configuration (whether that endpoint is one of ours), so they are read
 * together here, once per call, and handed to the policy. The endpoint set is
 * read once for the whole list rather than per source: it parses
 * `FOLD_ENDPOINTS`.
 */
function toPolicySources(sources: readonly ContextSource[]): ContextSourcePolicySource[] {
  const instanceKeys = new Set(listInstanceFoldEndpoints().map((endpoint) => foldEndpointKey(endpoint.url)));
  return sources.map((source) => {
    const endpointUrl = source.endpointUrl ?? (source.config as { url?: unknown }).url;
    const key = foldEndpointKey(typeof endpointUrl === "string" ? endpointUrl : null);
    return {
      id: source.id,
      type: source.type,
      custom: source.isManual === true,
      instanceEndpoint: key !== "" && instanceKeys.has(key),
      // Read off the row the sweep wrote (#700). No probe: this is a column.
      ...(source.availability ? { availability: source.availability } : {}),
    };
  });
}

/**
 * Build one source-policy snapshot from central project APIs, then resolve it
 * with the pure policy. A search sees the project's own sources and those it
 * inherits from the levels above; a management listing sees the project's own
 * connections only, because that is what a person edits there. No inherited
 * edge is ever persisted.
 */
export function resolveContextSearchSources(
  agentId: string,
  sources: readonly ContextSource[],
  projectScope: ProjectContextSearchScope | undefined,
  selection: ContextSourceSelection,
  resourceSnapshot?: ContextSourceResourceSnapshot,
): EffectiveContextSources {
  const resourceBindings =
    resourceSnapshot ??
    getContextSourceResourceBindings(
      agentId,
      projectScope ? contextSourceResourceScope(projectScope) : buildContextSearchResourceScope(undefined, agentId),
      [...sources],
    );
  const effectiveProjectScope: EffectiveContextProjectScope | undefined = projectScope
    ? {
        projectId: projectScope.projectId,
        projectSources: handedOffProjectSources(projectScope, selection),
        namedOnly: projectScope.namedOnly,
      }
    : undefined;
  return resolveEffectiveContextSources({
    sources: toPolicySources(sources),
    projectScope: effectiveProjectScope,
    memoryBindings: resourceBindings.memories,
    workspaceBindings: resourceBindings.workspaces,
    selection,
  });
}

/**
 * The membership half of the resolver's input: the hand-off itself, shaped
 * into `EffectiveContextProjectScope` and passed straight to
 * `resolveEffectiveContextSources`, its only consumer.
 */
function handedOffProjectSources(
  projectScope: ProjectContextSearchScope,
  selection: ContextSourceSelection,
): readonly ProjectContextSourceBinding[] {
  if (selection.kind.startsWith("management-")) {
    // search-scope-allow: a management listing is handed the project's OWN
    // connections, the ones a person edits there; the resolver decides.
    return projectScope.directFoldSourceIds.map((sourceId) => ({ sourceId, relation: "direct" as const }));
  }
  // search-scope-allow: a search is handed the effective bindings, own first
  // and then each level above; the resolver applies ownership to them.
  return projectScope.projectSourceBindings;
}

export function projectScopeIncludesFlow(
  scope: ProjectContextSearchScope,
  workspaceId: string | undefined,
  flowName: string,
): boolean {
  return typeof workspaceId === "string" && scope.flows.has(flowProjectEntityId(workspaceId, flowName));
}

/** Remove lower-scope indexed skills shadowed by the active project's catalogue. */
export function filterProjectSkillShadows(
  hits: Array<Record<string, unknown>>,
  projectSkillNames?: ReadonlySet<string>,
): Array<Record<string, unknown>> {
  if (!projectSkillNames?.size) {
    return hits;
  }
  return hits.filter((hit) => hit.type !== "skill" || !projectSkillNames.has(textFromUnknown(hit.skill_key ?? "")));
}
