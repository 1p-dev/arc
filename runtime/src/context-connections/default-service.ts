import { projectWorkspaceOwnershipById } from "../projects/workspace-scope.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  createContextConnectionsService,
  type ConnectionProjectLink,
  type ConnectionSourceRecord,
  type ContextConnectionsService,
} from "./service.js";

/**
 * The wiring is built once and shared. It has to be a `resolveGlobalSingleton`
 * slot rather than a module variable: the plugin loader compiles
 * `player-one/plugin-sdk/player-one-context-connections` in a registry of its own, so this
 * module is evaluated TWICE, and a module-scoped promise would give the
 * plugin's RPC handlers and its tool factory a second service over the same
 * stores. Nothing here caches store rows, so two would answer alike today --
 * and would stop doing so the first time anything in the wiring remembers
 * something, which is exactly the bug that does not announce itself.
 */
const SERVICE_STATE_KEY = Symbol.for("player-one.context-connections.default-service");

const state = resolveGlobalSingleton<{ service: Promise<ContextConnectionsService> | undefined }>(
  SERVICE_STATE_KEY,
  () => ({ service: undefined }),
);

async function sourceRecords(): Promise<ConnectionSourceRecord[]> {
  const { getContextSourceResourceSourceIds, listSources } = await import("../context-sources/service.js");
  const { foldEndpointKey, listInstanceFoldEndpoints } = await import("../knowledge/fold-instance-endpoints.js");
  const sources = listSources();
  const resourceDerivedSourceIds = getContextSourceResourceSourceIds(sources);
  const instanceKeys = new Set(listInstanceFoldEndpoints().map((endpoint) => foldEndpointKey(endpoint.url)));
  return sources.map((source) => {
    const endpointUrl = source.endpointUrl ?? (source.config as { url?: unknown }).url;
    const key = foldEndpointKey(typeof endpointUrl === "string" ? endpointUrl : null);
    return {
      id: source.id,
      type: source.type,
      name: source.name,
      description: source.description,
      custom: source.isManual === true,
      resourceDerived: resourceDerivedSourceIds.has(source.id),
      instanceEndpoint: key !== "" && instanceKeys.has(key),
      availability: source.availability ?? "ok",
      availabilityCheckedAt: source.availabilityCheckedAt ?? null,
      availabilityReason: source.availabilityReason ?? null,
    };
  });
}

async function buildDefaultService(): Promise<ContextConnectionsService> {
  const [{ DEFAULT_PROJECT_ID, PASSTHROUGH_AGENT_ID }, { MAX_PROJECT_AUTOMATIC_SOURCES }] = await Promise.all([
    import("../projects/store.js"),
    import("../search/context-search-scope.js"),
  ]);

  return createContextConnectionsService({
    defaultProjectId: DEFAULT_PROJECT_ID,
    primaryAgentId: "main",
    passthroughAgentId: PASSTHROUGH_AGENT_ID,
    sourceLimit: MAX_PROJECT_AUTOMATIC_SOURCES,

    async resolveProject(value) {
      const { resolveProjectIdByIdOrName } = await import("../projects/store.js");
      return resolveProjectIdByIdOrName(value);
    },

    async listProjects() {
      const { listProjects } = await import("../projects/store.js");
      return listProjects().map((project) => ({
        id: project.id,
        name: project.name,
        description: project.description,
      }));
    },

    async listProjectLinks(projectId, entityType) {
      if (entityType === "memory") {
        const { listGlobalMemoryConnections, listProjectMemoryConnections } =
          await import("../projects/memory-connections.js");
        const links = new Map<
          string,
          {
            entityId: string;
            access: "use" | "manage";
            projectAccess: "use" | "manage" | null;
            globalAccess: "use" | "manage" | null;
            mutable: boolean;
            relation: "direct" | "inherited";
            global: boolean;
          }
        >();
        for (const link of listProjectMemoryConnections(projectId)) {
          links.set(link.memoryId, {
            entityId: link.memoryId,
            access: link.access === "knowledge_write" ? "manage" : "use",
            projectAccess: link.access === "knowledge_write" ? "manage" : "use",
            globalAccess: null,
            mutable: true,
            relation: "direct",
            global: false,
          });
        }
        for (const link of listGlobalMemoryConnections()) {
          const current = links.get(link.memoryId);
          const globalAccess = link.access === "knowledge_write" ? "manage" : "use";
          links.set(
            link.memoryId,
            current
              ? {
                  ...current,
                  access: current.access === "manage" || globalAccess === "manage" ? "manage" : "use",
                  globalAccess,
                  global: true,
                }
              : {
                  entityId: link.memoryId,
                  access: globalAccess,
                  projectAccess: null,
                  globalAccess,
                  mutable: false,
                  relation: "inherited",
                  global: true,
                },
          );
        }
        return [...links.values()];
      }

      const { listGlobalLinks, listLinksForProject } = await import("../projects/store.js");
      const direct: ConnectionProjectLink[] = listLinksForProject(projectId, entityType).map((link) => {
        const mutable = (link as typeof link & { mutable?: boolean }).mutable !== false;
        return {
          entityId: link.entityId,
          access: link.access,
          projectAccess: link.access,
          globalAccess: null as "use" | "manage" | null,
          mutable,
          relation: mutable ? ("direct" as const) : ("inherited" as const),
          global: false,
        };
      });
      if (entityType === "agent") {
        return direct;
      }
      const links = new Map<string, ConnectionProjectLink>(direct.map((link) => [link.entityId, link]));
      for (const link of listGlobalLinks(entityType)) {
        const current = links.get(link.entityId);
        links.set(
          link.entityId,
          current
            ? {
                ...current,
                access: current.access === "manage" || link.access === "manage" ? "manage" : "use",
                globalAccess: link.access,
                global: true,
              }
            : {
                entityId: link.entityId,
                access: link.access,
                projectAccess: null,
                globalAccess: link.access,
                mutable: false,
                relation: "inherited",
                global: true,
              },
        );
      }
      return [...links.values()];
    },

    async projectChangeRefusal(agentId, projectId) {
      const { harnessProjectChangeRefusal } = await import("../agents/harness-permissions/index.js");
      return harnessProjectChangeRefusal(agentId, projectId);
    },

    async listProjectsForEntity(entityType, entityId) {
      const { listProjectsForEntity } = await import("../projects/store.js");
      return listProjectsForEntity(entityType, entityId).map((project) => ({
        id: project.id,
        name: project.name,
        description: project.description,
      }));
    },

    async setEntityProjects(entityType, entityId, projectIds) {
      const { setEntityProjects } = await import("../projects/store.js");
      setEntityProjects(entityType, entityId, projectIds);
    },

    async setProjectResourceLink(entityType, entityId, projectId, linkPolicy) {
      if (entityType === "memory") {
        const { setProjectMemoryAccess } = await import("../memory-space-registry/attach.js");
        setProjectMemoryAccess({ projectId, memoryId: entityId, linkPolicy });
        return;
      }
      const { setProjectLink } = await import("../projects/store.js");
      setProjectLink({ projectId, entityType, entityId, access: linkPolicy });
    },

    async deleteProjectResourceLink(entityType, entityId, projectId) {
      if (entityType === "memory") {
        const { removeProjectMemoryAccess } = await import("../memory-space-registry/attach.js");
        return removeProjectMemoryAccess(projectId, entityId);
      }
      const { deleteProjectLink } = await import("../projects/store.js");
      return deleteProjectLink(projectId, entityType, entityId);
    },

    async getGlobalResourceLink(entityType, entityId) {
      if (entityType === "memory") {
        const { getGlobalMemoryAccess } = await import("../memory-space-registry/attach.js");
        return getGlobalMemoryAccess(entityId);
      }
      const { getGlobalLink } = await import("../projects/store.js");
      const link = getGlobalLink("workspace", entityId);
      return { enabled: link !== null, linkPolicy: link?.access ?? "use" };
    },

    async setGlobalResourceLink(entityType, entityId, enabled, linkPolicy, confirmGlobalWrite) {
      if (entityType === "memory") {
        const { setGlobalMemoryAccess } = await import("../memory-space-registry/attach.js");
        setGlobalMemoryAccess({
          memoryId: entityId,
          enabled,
          linkPolicy,
          confirmGlobalWrite,
        });
        return;
      }
      const { deleteGlobalLink, setGlobalLink } = await import("../projects/store.js");
      if (!enabled) {
        deleteGlobalLink("workspace", entityId);
        return;
      }
      if (linkPolicy === "manage" && !confirmGlobalWrite) {
        throw new Error("global Workspace manage requires explicit confirmation");
      }
      setGlobalLink({ entityType: "workspace", entityId, access: linkPolicy });
    },

    async listAgents() {
      const [{ getAllAgentProfiles }, { agentExecutionKindForPrincipal }] = await Promise.all([
        import("../agents/registry/profiles.js"),
        import("../agents/policy/local-resource-principal.js"),
      ]);
      // THE KIND COMES FROM THE PRINCIPAL RESOLVER, not from the id, not from
      // the profile and not from a second read of the entries. A person filing
      // agents into a project is picking from a list where an agent that runs
      // on somebody else's installation looks exactly like one of ours, and
      // membership is the one thing they ARE allowed to change about it
      // (operator ruling, 2026-09-20: the local receiver puts an imported agent
      // wherever it likes). They should be able to see which is which while
      // they do it, and the mark has to agree with what the resolver refuses
      // the same agent everywhere else.
      return getAllAgentProfiles().map((profile) => {
        const kind = agentExecutionKindForPrincipal(profile.agentId);
        return {
          id: profile.agentId,
          name: profile.name,
          description: profile.description ?? profile.strengths ?? null,
          // Absent when the entry names a kind this build cannot read, which is
          // undescribed rather than local. A reader must not take the absence
          // as "runs here".
          ...(kind ? { executionKind: kind } : {}),
        };
      });
    },

    async isAgentJailed(agentId) {
      const { isAgentJailed } = await import("../agents/policy/local-resource-principal.js");
      return isAgentJailed(agentId);
    },

    async listMemories() {
      const [{ listMemorySpaces }, { listSources, resolveMemorySystemFoldSourceId }, { memorySpaceCard }] =
        await Promise.all([
          import("../memory-space-registry/registry.js"),
          import("../context-sources/service.js"),
          import("../memory-space-registry/card.js"),
        ]);
      const sources = listSources();
      // Every memory space, of every kind, from the one registry, by its
      // registry id, with the ref, title and description every output gives it.
      return listMemorySpaces().map((space) => {
        const card = memorySpaceCard(space);
        const shown = {
          name: card.title,
          description: card.description,
          ...(card.ref ? { ref: card.ref } : {}),
          ...(card.repository ? { repository: card.repository } : {}),
        };
        return space.kind === "instance"
          ? {
              id: space.id,
              kind: "instance" as const,
              slug: space.slug,
              ...shown,
              spaceKind: space.system.space_kind,
              ownerAgentId: space.system.owner_agent_id,
              audience: space.system.audience,
              access: space.system.access_json,
              sourceId: resolveMemorySystemFoldSourceId(space.system, sources),
            }
          : {
              id: space.id,
              kind: space.kind,
              ...shown,
              spaceKind: "shared" as const,
              ownerAgentId: null,
              audience: "internal" as const,
              access: { audience: "internal" as const, owners: [], agents: {} },
              sourceId: sources.some((source) => source.id === space.indexSource) ? space.indexSource : null,
            };
      });
    },

    async resolveMemoryId(value) {
      const { resolveMemorySpace } = await import("../memory-space-registry/registry.js");
      return resolveMemorySpace(value)?.id ?? null;
    },

    async listWorkspaces() {
      const [{ workspaceList }, { listSources, sourceFoldProjectId }] = await Promise.all([
        import("../workspaces/manager.js"),
        import("../context-sources/service.js"),
      ]);
      const sourceIdByFoldProjectId = new Map<string, string>();
      for (const source of listSources()) {
        const projectId = sourceFoldProjectId(source);
        if (projectId && !sourceIdByFoldProjectId.has(projectId)) {
          sourceIdByFoldProjectId.set(projectId, source.id);
        }
      }
      const ownershipById = projectWorkspaceOwnershipById();
      return (await workspaceList()).map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
        description: workspace.description ?? null,
        kind: workspace.kind ?? "workspace",
        ...(workspace.agentId ? { agentId: workspace.agentId } : {}),
        memorySpaceIds: ownershipById.get(workspace.id)?.memorySpaceIds ?? [],
        foldAttached: Boolean(workspace.foldProjectId),
        sourceId: workspace.foldProjectId ? (sourceIdByFoldProjectId.get(workspace.foldProjectId) ?? null) : null,
      }));
    },

    listSources: sourceRecords,

    async listProjectSkills(projectId) {
      const { listProjectSkills } = await import("../projects/skills-store.js");
      return (await listProjectSkills(projectId)).map((skill) => ({
        name: skill.name,
        library: skill.library,
        visibility: skill.visibility,
      }));
    },

    async listProjectSourceLinks(projectId) {
      const { getProjectSources } = await import("../context-sources/service.js");
      // search-scope-allow: the Project Knowledge management surface listing
      // which sources are CONNECTED, so a person can edit the connections.
      // Nothing here is searched; `resolveSources` below is this port's search
      // path and it goes through the resolver.
      return getProjectSources(projectId).map((link) => ({
        sourceId: link.sourceId,
        mutable: true,
        relation: "direct" as const,
      }));
    },

    async getProjectDirectSourceIds(projectId) {
      const { getProjectDirectSourceIds } = await import("../context-sources/service.js");
      // search-scope-allow: the read-back for the same management surface --
      // the ids `setProjectSourceIds` writes, echoed to the editor. Direct
      // only, so a parent's edge is never written back into the child.
      return getProjectDirectSourceIds(projectId);
    },

    async setProjectSourceIds(projectId, sourceIds) {
      const { setProjectSources } = await import("../context-sources/service.js");
      setProjectSources(projectId, sourceIds);
    },

    async resolveSources(agentId, projectId, sources, selection) {
      const [{ buildProjectContextSearchScope, resolveContextSearchSources }, { listSources }] = await Promise.all([
        import("../search/context-search-scope.js"),
        import("../context-sources/service.js"),
      ]);
      const requestedIds = new Set(sources.map((source) => source.id));
      return resolveContextSearchSources(
        agentId,
        listSources().filter((source) => requestedIds.has(source.id)),
        buildProjectContextSearchScope(projectId, agentId),
        selection,
      );
    },

    async removeStaleSources() {
      const [
        { listRemovableFoldSources },
        { deleteSource, getContextSourceResourceSourceIds, listSources },
        { listFoldSourceProjectLinks },
      ] = await Promise.all([
        import("../context-sources/availability.js"),
        import("../context-sources/service.js"),
        import("../context-sources/store.js"),
      ]);
      // A Memory Space's or Workspace's own Fold source is that resource's
      // binding: it is repaired through the resource, never deleted here.
      const stale = listRemovableFoldSources(getContextSourceResourceSourceIds(listSources()));
      const removed = stale.map((source) => ({
        id: source.id,
        name: source.name,
        reason: source.availabilityReason,
        since: source.availabilityCheckedAt,
        projectIds: listFoldSourceProjectLinks(source.id).map((link) => link.projectId),
      }));
      for (const source of stale) {
        deleteSource(source.id);
      }
      return removed;
    },

    async listKeptMissingSources() {
      return await (await import("../context-sources/kept-source.js")).listKeptMissingSources();
    },

    async listInheritedKnowledge(projectId, itemType) {
      const items =
        itemType === "source"
          ? (await import("../context-sources/service.js")).listInheritedProjectSources(projectId)
          : (await import("../projects/knowledge-inheritance.js")).listInheritedKnowledge(projectId, itemType);
      return items.map((item) => ({
        itemId: item.itemId,
        projectId: item.fromProjectId,
        projectName: item.fromProjectName,
        depth: item.depth,
        access: item.access,
        ceiling: item.ceiling,
        ceilingProjectId: item.ceilingProjectId,
        ceilingProjectName: item.ceilingProjectName,
        setting: item.setting,
      }));
    },

    async hasSubProjects(projectId) {
      const { listProjectChildren } = await import("../projects/ancestry.js");
      return listProjectChildren(projectId).length > 0;
    },

    async listPassOnOff(projectId, itemType) {
      const { readPassOnOffItemIds } = await import("../projects/knowledge-inheritance.js");
      return [...readPassOnOffItemIds(projectId, itemType)];
    },

    async listNamedOnly(projectId, itemType) {
      const [{ readNamedOnlyItemIds }, { readNamedOnlyMemoryIds }] = await Promise.all([
        import("../projects/knowledge-inheritance.js"),
        import("../memory-space-registry/repository-search.js"),
      ]);
      return [
        ...(itemType === "memory" ? readNamedOnlyMemoryIds(projectId) : readNamedOnlyItemIds(projectId, itemType)),
      ];
    },

    async listNamedAbove(projectId, itemType) {
      const { readNamedAboveItems } = await import("../projects/knowledge-inheritance.js");
      return readNamedAboveItems(projectId, itemType);
    },

    async updateInheritance(input) {
      const [
        { updateKnowledgeInheritance },
        { projectDirectSourceAccess },
        { requireAttachableMemorySpace },
        { memorySearchedOnlyWhenNamedByDefault },
      ] = await Promise.all([
        import("../projects/knowledge-inheritance-update.js"),
        import("../context-sources/service.js"),
        import("../memory-space-registry/attach.js"),
        import("../memory-space-registry/repository-search.js"),
      ]);
      // A memory's setting is written only for a memory space that may be
      // attached on its own, by its registry id: an id that names no space
      // writes no row.
      const memoryId = input.itemType === "memory" ? requireAttachableMemorySpace(input.itemId).id : null;
      const named = memoryId
        ? { ...input, itemId: memoryId, namedByDefault: memorySearchedOnlyWhenNamedByDefault(memoryId) }
        : input;
      return updateKnowledgeInheritance(named, named.itemType === "source" ? projectDirectSourceAccess : undefined);
    },

    async emitUpdated(projectIds, payload) {
      const [{ emitContextConnectionsUpdated }, { withProjectDescendants }] = await Promise.all([
        import("../infra/domain-events/publishers.js"),
        import("../projects/ancestry.js"),
      ]);
      emitContextConnectionsUpdated(withProjectDescendants(projectIds), payload);
    },
  });
}

export function getContextConnectionsService(): Promise<ContextConnectionsService> {
  state.service ??= buildDefaultService();
  return state.service;
}

/** Drop the built wiring. For tests that need a fresh one; `vi.resetModules()`
 *  hands back a fresh module but the same singleton. Deliberately not on the
 *  seam: nothing in the plugin may reset the host's service. */
export function clearContextConnectionsServiceForTests(): void {
  state.service = undefined;
}
