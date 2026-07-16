import {
  createFoldSourcesService,
  type FoldSourcesService,
  type ManualFoldSourceRecord,
  type ManualFoldSourceWrite,
} from "./service.js";

let singleton: Promise<FoldSourcesService> | undefined;

async function resourceDerivedSourceIds(): Promise<ReadonlySet<string>> {
  const { getContextSourceResourceSourceIds } = await import("../context-sources.js");
  return getContextSourceResourceSourceIds();
}

function toRecord(source: {
  id: string;
  name: string;
  endpointUrl?: string | null;
  foldProjectId?: string | null;
  isManual?: boolean;
  config: Record<string, unknown>;
  updatedAt: string;
}): ManualFoldSourceRecord {
  if (!source.endpointUrl || !source.foldProjectId) {
    throw new Error(`manual_fold_source_identity_missing:${source.id}`);
  }
  return {
    id: source.id,
    displayName: source.name,
    endpointUrl: source.endpointUrl,
    foldProjectId: source.foldProjectId,
    slug: typeof source.config.slug === "string" ? source.config.slug : "",
    ...(typeof source.config.provider === "string" ? { provider: source.config.provider } : {}),
    ...(typeof source.config.rootPath === "string" ? { rootPath: source.config.rootPath } : {}),
    custom: source.isManual === true,
    updatedAt: source.updatedAt,
  };
}

function storeInput(source: ManualFoldSourceWrite) {
  return {
    id: source.id,
    name: source.displayName,
    description: null,
    endpointUrl: source.endpointUrl,
    foldProjectId: source.foldProjectId,
    config: {
      slug: source.slug,
      projectId: source.foldProjectId,
      url: source.endpointUrl,
      ...(source.provider ? { provider: source.provider } : {}),
      ...(source.rootPath ? { rootPath: source.rootPath } : {}),
    },
  };
}

async function buildDefaultService(): Promise<FoldSourcesService> {
  return createFoldSourcesService({
    async resolveProject(value) {
      const { resolveProjectIdByIdOrName } = await import("../projects.js");
      return resolveProjectIdByIdOrName(value);
    },

    async listProjects() {
      const { listProjects } = await import("../projects.js");
      return listProjects().map((project) => ({ id: project.id, name: project.name }));
    },

    async listAgentProjectIds(agentId) {
      const { listProjectsForEntity } = await import("../projects.js");
      return listProjectsForEntity("agent", agentId).map((project) => project.id);
    },

    async listManualSources(input) {
      const { listManualFoldSourcesPage } = await import("openclaw/plugin-sdk/context-sources");
      const page = listManualFoldSourcesPage({
        query: input.query,
        limit: input.limit,
        offset: input.offset,
        ...(input.linkedProjectId ? { projectId: input.linkedProjectId } : {}),
        ...(input.excludeSourceIds ? { excludeSourceIds: input.excludeSourceIds } : {}),
      });
      return {
        items: page.items.map(toRecord),
        total: page.total,
        projectIdsBySourceId: page.projectIdsBySourceId,
      };
    },

    async getManualSource(id) {
      const { getManualFoldSource } = await import("openclaw/plugin-sdk/context-sources");
      const source = getManualFoldSource(id);
      return source ? toRecord(source) : null;
    },

    async findSourceByIdentity(endpointUrl, foldProjectId) {
      const { findFoldSourceByIdentity } = await import("openclaw/plugin-sdk/context-sources");
      const source = findFoldSourceByIdentity(endpointUrl, foldProjectId);
      return source ? toRecord(source) : null;
    },

    async createOrPromoteManualSource(source, linkProjectId) {
      const { createOrPromoteManualFoldSource } = await import("openclaw/plugin-sdk/context-sources");
      createOrPromoteManualFoldSource(
        storeInput(source),
        linkProjectId ? { projectId: linkProjectId } : undefined,
      );
    },

    async upsertManualSource(source) {
      const { updateManualFoldSource } = await import("openclaw/plugin-sdk/context-sources");
      const { id: _id, ...input } = storeInput(source);
      updateManualFoldSource(source.id, input);
      const { clearFoldSourceClientCache } = await import("../context-sources.js");
      clearFoldSourceClientCache(source.id);
    },

    async setSourceLinkedToProject(sourceId, projectId, linked) {
      const { addProjectSources, removeProjectSources } = await import("../context-sources.js");
      if (linked) addProjectSources(projectId, [sourceId]);
      else removeProjectSources(projectId, [sourceId]);
    },

    async listSourceProjectIds(sourceId) {
      const { listFoldSourceProjectLinks } = await import("openclaw/plugin-sdk/context-sources");
      return listFoldSourceProjectLinks(sourceId).map((link) => link.projectId);
    },

    async deleteManualSource(id) {
      const { deleteManualFoldSource } = await import("openclaw/plugin-sdk/context-sources");
      deleteManualFoldSource(id);
    },

    async isResourceDerivedSource(sourceId) {
      return (await resourceDerivedSourceIds()).has(sourceId);
    },

    async listResourceDerivedSourceIds() {
      return resourceDerivedSourceIds();
    },

    async hasCredential(sourceId) {
      const { hasFoldSourceCredential } = await import("../fold-source-credentials.js");
      return hasFoldSourceCredential(sourceId);
    },

    async listCredentialSourceIds(sourceIds) {
      const { listFoldSourceCredentialIds } = await import("../fold-source-credentials.js");
      return listFoldSourceCredentialIds(sourceIds);
    },

    async readCredential(sourceId) {
      const { readFoldSourceCredential } = await import("../fold-source-credentials.js");
      return readFoldSourceCredential(sourceId);
    },

    async setCredential(sourceId, apiKey) {
      const { setFoldSourceCredential } = await import("../fold-source-credentials.js");
      await setFoldSourceCredential(sourceId, apiKey);
      const { clearFoldSourceClientCache } = await import("../context-sources.js");
      clearFoldSourceClientCache(sourceId);
    },

    async deleteCredential(sourceId) {
      const { deleteFoldSourceCredential } = await import("../fold-source-credentials.js");
      await deleteFoldSourceCredential(sourceId);
      const { clearFoldSourceClientCache } = await import("../context-sources.js");
      clearFoldSourceClientCache(sourceId);
    },

    async getFoldProject(endpointUrl, apiKey, projectId) {
      const { FoldClient } = await import("../tools/fold-client.js");
      return new FoldClient(endpointUrl, apiKey).getProject(projectId);
    },

    async emitUpdated(projectIds, payload) {
      const { emitContextConnectionsUpdated } = await import("../events/publishers.js");
      emitContextConnectionsUpdated(projectIds, { ...payload, entityType: "source" });
    },
  });
}

export function getFoldSourcesService(): Promise<FoldSourcesService> {
  singleton ??= buildDefaultService();
  return singleton;
}
