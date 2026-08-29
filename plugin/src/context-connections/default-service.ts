import {
  createContextConnectionsService,
  type ConnectionProjectLink,
  type ConnectionSourceRecord,
  type ContextConnectionsService,
} from "easy/plugin-sdk/easy-context-sources";
import { projectWorkspaceOwnershipById } from "easy/plugin-sdk/easy-projects-scope";

let singleton: Promise<ContextConnectionsService> | undefined;

async function sourceRecords(): Promise<ConnectionSourceRecord[]> {
  const { getContextSourceResourceSourceIds, listSources } = await import("easy/plugin-sdk/easy-context-sources");
  const sources = listSources();
  const resourceDerivedSourceIds = getContextSourceResourceSourceIds(sources);
  return sources.map((source) => ({
    id: source.id,
    type: source.type,
    name: source.name,
    description: source.description,
    custom: source.isManual === true,
    resourceDerived: resourceDerivedSourceIds.has(source.id),
  }));
}

async function buildDefaultService(): Promise<ContextConnectionsService> {
  const [{ DEFAULT_PROJECT_ID, PASSTHROUGH_AGENT_ID }, { MAX_SEARCH_SOURCES }] = await Promise.all([
    import("easy/plugin-sdk/projects"),
    import("../tools/context-search.js"),
  ]);

  return createContextConnectionsService({
    defaultProjectId: DEFAULT_PROJECT_ID,
    primaryAgentId: "main",
    passthroughAgentId: PASSTHROUGH_AGENT_ID,
    sourceLimit: MAX_SEARCH_SOURCES,

    async resolveProject(value) {
      const { resolveProjectIdByIdOrName } = await import("easy/plugin-sdk/projects");
      return resolveProjectIdByIdOrName(value);
    },

    async listProjects() {
      const { listProjects } = await import("easy/plugin-sdk/projects");
      return listProjects().map((project) => ({
        id: project.id,
        name: project.name,
        description: project.description,
      }));
    },

    async listProjectLinks(projectId, entityType) {
      if (entityType === "memory") {
        const { listGlobalMemoryConnections, listProjectMemoryConnections } =
          await import("easy/plugin-sdk/projects");
        const links = new Map<string, {
          entityId: string;
          access: "use" | "manage";
          projectAccess: "use" | "manage" | null;
          globalAccess: "use" | "manage" | null;
          mutable: boolean;
          relation: "direct" | "inherited";
          global: boolean;
        }>();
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
          links.set(link.memoryId, current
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
              });
        }
        return [...links.values()];
      }

      const { listGlobalLinks, listLinksForProject } = await import("easy/plugin-sdk/projects");
      const direct: ConnectionProjectLink[] = listLinksForProject(projectId, entityType).map((link) => {
        const mutable = (link as typeof link & { mutable?: boolean }).mutable !== false;
        return {
          entityId: link.entityId,
          access: link.access,
          projectAccess: link.access,
          globalAccess: null as "use" | "manage" | null,
          mutable,
          relation: mutable ? "direct" as const : "inherited" as const,
          global: false,
        };
      });
      if (entityType === "agent") return direct;
      const links = new Map<string, ConnectionProjectLink>(
        direct.map((link) => [link.entityId, link]),
      );
      for (const link of listGlobalLinks(entityType)) {
        const current = links.get(link.entityId);
        links.set(link.entityId, current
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
            });
      }
      return [...links.values()];
    },

    async listProjectsForEntity(entityType, entityId) {
      const { listProjectsForEntity } = await import("easy/plugin-sdk/projects");
      return listProjectsForEntity(entityType, entityId).map((project) => ({
        id: project.id,
        name: project.name,
        description: project.description,
      }));
    },

    async setEntityProjects(entityType, entityId, projectIds) {
      const { setEntityProjects } = await import("easy/plugin-sdk/projects");
      setEntityProjects(entityType, entityId, projectIds);
    },

    async setProjectResourceLink(entityType, entityId, projectId, linkPolicy) {
      if (entityType === "memory") {
        const { setProjectMemoryAccess } = await import("../memory-connections.js");
        setProjectMemoryAccess({ projectId, memoryId: entityId, linkPolicy });
        return;
      }
      const { setProjectLink } = await import("easy/plugin-sdk/projects");
      setProjectLink({ projectId, entityType, entityId, access: linkPolicy });
    },

    async deleteProjectResourceLink(entityType, entityId, projectId) {
      if (entityType === "memory") {
        const { removeProjectMemoryAccess } = await import("../memory-connections.js");
        return removeProjectMemoryAccess(projectId, entityId);
      }
      const { deleteProjectLink } = await import("easy/plugin-sdk/projects");
      return deleteProjectLink(projectId, entityType, entityId);
    },

    async getGlobalResourceLink(entityType, entityId) {
      if (entityType === "memory") {
        const { getGlobalMemoryAccess } = await import("../memory-connections.js");
        return getGlobalMemoryAccess(entityId);
      }
      const { getGlobalLink } = await import("easy/plugin-sdk/projects");
      const link = getGlobalLink("workspace", entityId);
      return { enabled: link !== null, linkPolicy: link?.access ?? "use" };
    },

    async setGlobalResourceLink(entityType, entityId, enabled, linkPolicy, confirmGlobalWrite) {
      if (entityType === "memory") {
        const { setGlobalMemoryAccess } = await import("../memory-connections.js");
        setGlobalMemoryAccess({
          memoryId: entityId,
          enabled,
          linkPolicy,
          confirmGlobalWrite,
        });
        return;
      }
      const { deleteGlobalLink, setGlobalLink } = await import("easy/plugin-sdk/projects");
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
      const { getAllAgentProfiles } = await import("easy/plugin-sdk/easy-agents");
      return getAllAgentProfiles().map((profile) => ({
        id: profile.agentId,
        name: profile.name,
        description: profile.description ?? profile.strengths ?? null,
      }));
    },

    async isAgentSandboxed(agentId) {
      const { isAgentSandboxed } = await import("easy/plugin-sdk/easy-agents");
      return isAgentSandboxed(agentId);
    },

    async listMemories() {
      const [{ listMemorySystems }, { listSources, resolveMemorySystemFoldSourceId }] = await Promise.all([
        import("easy/plugin-sdk/easy-knowledge"),
        import("easy/plugin-sdk/easy-context-sources"),
      ]);
      const sources = listSources();
      return listMemorySystems().map((memory) => ({
        id: memory.slug,
        name: memory.title ?? memory.slug,
        description: memory.summary ?? memory.purpose,
        spaceKind: memory.space_kind,
        ownerAgentId: memory.owner_agent_id,
        audience: memory.audience,
        access: memory.access_json,
        sourceId: resolveMemorySystemFoldSourceId(memory, sources),
      }));
    },

    async listWorkspaces() {
      const [{ workspaceList }, { listSources, sourceFoldProjectId }] = await Promise.all([
        import("easy/plugin-sdk/easy-workspaces"),
        import("easy/plugin-sdk/easy-context-sources"),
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
        sourceId: workspace.foldProjectId
          ? sourceIdByFoldProjectId.get(workspace.foldProjectId) ?? null
          : null,
      }));
    },

    listSources: sourceRecords,

    async listProjectSkills(projectId) {
      const { listProjectSkills } = await import("easy/plugin-sdk/projects");
      return (await listProjectSkills(projectId)).map((skill) => ({
        name: skill.name,
        library: skill.library,
        visibility: skill.visibility,
      }));
    },

    async listProjectSourceLinks(projectId) {
      const { getProjectSources } = await import("easy/plugin-sdk/easy-context-sources");
      return getProjectSources(projectId).map((link) => ({
        sourceId: link.sourceId,
        mutable: true,
        relation: "direct" as const,
      }));
    },

    async getProjectSourceIds(projectId) {
      const { getProjectSourceIds } = await import("easy/plugin-sdk/easy-context-sources");
      return getProjectSourceIds(projectId);
    },

    async setProjectSourceIds(projectId, sourceIds) {
      const { setProjectSources } = await import("easy/plugin-sdk/easy-context-sources");
      setProjectSources(projectId, sourceIds);
    },

    async resolveSources(agentId, projectId, sources, selection) {
      const [
        { buildProjectContextSearchScope, resolveContextSearchSources },
        { listSources },
      ] = await Promise.all([
        import("../tools/context-search.js"),
        import("easy/plugin-sdk/easy-context-sources"),
      ]);
      const requestedIds = new Set(sources.map((source) => source.id));
      return resolveContextSearchSources(
        agentId,
        listSources().filter((source) => requestedIds.has(source.id)),
        buildProjectContextSearchScope(projectId, agentId),
        selection,
      );
    },

    async emitUpdated(projectIds, payload) {
      const { emitContextConnectionsUpdated } = await import("easy/plugin-sdk/easy-domain-events");
      emitContextConnectionsUpdated(projectIds, payload);
    },
  });
}

export function getContextConnectionsService(): Promise<ContextConnectionsService> {
  singleton ??= buildDefaultService();
  return singleton;
}
