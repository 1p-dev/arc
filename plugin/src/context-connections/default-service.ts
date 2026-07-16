import {
  createContextConnectionsService,
  type ConnectionAccessJson,
  type ConnectionMemoryRecord,
  type ConnectionSourceRecord,
  type ContextConnectionsService,
} from "./service.js";

let singleton: Promise<ContextConnectionsService> | undefined;

function sourceProjectId(source: { config: Record<string, unknown> }): string | null {
  const value = source.config.projectId;
  return typeof value === "string" && value ? value : null;
}

async function sourceRecords(): Promise<ConnectionSourceRecord[]> {
  const { listSources } = await import("../context-sources.js");
  return listSources().map((source) => ({
    id: source.id,
    type: source.type,
    name: source.name,
    description: source.description,
  }));
}

async function memoryRecord(memoryId: string): Promise<ConnectionMemoryRecord | null> {
  const [{ getMemorySystem }, { listSources, resolveMemorySystemFoldSourceId }] = await Promise.all([
    import("../memory-systems.js"),
    import("../context-sources.js"),
  ]);
  const memory = getMemorySystem(memoryId);
  if (!memory) return null;
  return {
    id: memory.slug,
    name: memory.title ?? memory.slug,
    description: memory.summary ?? memory.purpose,
    audience: memory.audience,
    access: memory.access_json,
    sourceId: resolveMemorySystemFoldSourceId(memory, listSources()),
  };
}

async function buildDefaultService(): Promise<ContextConnectionsService> {
  const [{ DEFAULT_PROJECT_ID, PASSTHROUGH_AGENT_ID }, { MAX_SEARCH_SOURCES }] = await Promise.all([
    import("../projects.js"),
    import("../tools/context-search.js"),
  ]);

  return createContextConnectionsService({
    defaultProjectId: DEFAULT_PROJECT_ID,
    passthroughAgentId: PASSTHROUGH_AGENT_ID,
    sourceLimit: MAX_SEARCH_SOURCES,

    async resolveProject(value) {
      const { resolveProjectIdByIdOrName } = await import("../projects.js");
      return resolveProjectIdByIdOrName(value);
    },

    async listProjects() {
      const { listProjects } = await import("../projects.js");
      return listProjects().map((project) => ({
        id: project.id,
        name: project.name,
        description: project.description,
      }));
    },

    async listProjectLinks(projectId, entityType) {
      const { listLinksForProject } = await import("../projects.js");
      return listLinksForProject(projectId, entityType).map((link) => {
        const mutable = (link as typeof link & { mutable?: boolean }).mutable !== false;
        return {
          entityId: link.entityId,
          mutable,
          relation: mutable ? "direct" as const : "inherited" as const,
        };
      });
    },

    async listProjectsForEntity(entityType, entityId) {
      const { listProjectsForEntity } = await import("../projects.js");
      return listProjectsForEntity(entityType, entityId).map((project) => ({
        id: project.id,
        name: project.name,
        description: project.description,
      }));
    },

    async setEntityProjects(entityType, entityId, projectIds) {
      const { setEntityProjects } = await import("../projects.js");
      setEntityProjects(entityType, entityId, projectIds);
    },

    async listAgents() {
      const { getAllAgentProfiles } = await import("../agent-registry.js");
      return getAllAgentProfiles().map((profile) => ({
        id: profile.agentId,
        name: profile.name,
        description: profile.description ?? profile.strengths ?? null,
      }));
    },

    async isAgentSandboxed(agentId) {
      const { isAgentSandboxed } = await import("../agent-sandbox.js");
      return isAgentSandboxed(agentId);
    },

    async listMemories() {
      const [{ listMemorySystems }, { listSources, resolveMemorySystemFoldSourceId }] = await Promise.all([
        import("../memory-systems.js"),
        import("../context-sources.js"),
      ]);
      const sources = listSources();
      return listMemorySystems().map((memory) => ({
        id: memory.slug,
        name: memory.title ?? memory.slug,
        description: memory.summary ?? memory.purpose,
        audience: memory.audience,
        access: memory.access_json,
        sourceId: resolveMemorySystemFoldSourceId(memory, sources),
      }));
    },

    getMemory: memoryRecord,

    async updateMemoryAccess(memoryId, access, actor) {
      const { updateAccessJson } = await import("../memory-systems.js");
      updateAccessJson(memoryId, access as ConnectionAccessJson, actor);
    },

    async listWorkspaces() {
      const [{ workspaceList }, { listSources }] = await Promise.all([
        import("../tools/workspace-manager.js"),
        import("../context-sources.js"),
      ]);
      const sourceIdByFoldProjectId = new Map<string, string>();
      for (const source of listSources()) {
        const projectId = sourceProjectId({ config: source.config });
        if (projectId && !sourceIdByFoldProjectId.has(projectId)) {
          sourceIdByFoldProjectId.set(projectId, source.id);
        }
      }
      return (await workspaceList()).map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
        description: workspace.description ?? null,
        kind: workspace.kind ?? "workspace",
        ...(workspace.agentId ? { agentId: workspace.agentId } : {}),
        sourceId: workspace.foldProjectId
          ? sourceIdByFoldProjectId.get(workspace.foldProjectId) ?? null
          : null,
      }));
    },

    listSources: sourceRecords,

    async listProjectSkills(projectId) {
      const { listProjectSkills } = await import("../projects.js");
      return (await listProjectSkills(projectId)).map((skill) => ({
        name: skill.name,
        library: skill.library,
        visibility: skill.visibility,
      }));
    },

    async listProjectSourceLinks(projectId) {
      const { getProjectSources } = await import("../context-sources.js");
      return getProjectSources(projectId).map((link) => ({
        sourceId: link.sourceId,
        mutable: true,
        relation: "direct" as const,
      }));
    },

    async getProjectSourceIds(projectId) {
      const { getProjectSourceIds } = await import("../context-sources.js");
      return getProjectSourceIds(projectId);
    },

    async setProjectSourceIds(projectId, sourceIds) {
      const { setProjectSources } = await import("../context-sources.js");
      setProjectSources(projectId, sourceIds);
    },

    async resolveSources(agentId, projectId, sources, selection) {
      const [
        { buildProjectContextSearchScope, resolveContextSearchSources },
        { listSources },
      ] = await Promise.all([
        import("../tools/context-search.js"),
        import("../context-sources.js"),
      ]);
      const requestedIds = new Set(sources.map((source) => source.id));
      return resolveContextSearchSources(
        agentId,
        listSources().filter((source) => requestedIds.has(source.id)),
        buildProjectContextSearchScope(projectId),
        selection,
      );
    },

    async emitUpdated(projectIds, payload) {
      const { emitContextConnectionsUpdated } = await import("../events/publishers.js");
      emitContextConnectionsUpdated(projectIds, payload);
    },
  });
}

export function getContextConnectionsService(): Promise<ContextConnectionsService> {
  singleton ??= buildDefaultService();
  return singleton;
}
