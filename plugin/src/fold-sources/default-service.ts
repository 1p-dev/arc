import {
  createFoldSourcesService,
  type FoldSourcesService,
  type ManualFoldSourceRecord,
  type ManualFoldSourceWrite,
} from "./service.js";
import { optionalFoldSourceCredentialRef } from "easy/plugin-sdk/easy-fold";

let singleton: Promise<FoldSourcesService> | undefined;

async function resourceDerivedSourceIds(): Promise<ReadonlySet<string>> {
  const { getContextSourceResourceSourceIds } = await import("easy/plugin-sdk/easy-context-sources");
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
  const credentialRef = optionalFoldSourceCredentialRef(source.config.credentialRef);
  return {
    id: source.id,
    displayName: source.name,
    endpointUrl: source.endpointUrl,
    foldProjectId: source.foldProjectId,
    slug: typeof source.config.slug === "string" ? source.config.slug : "",
    ...(typeof source.config.provider === "string" ? { provider: source.config.provider } : {}),
    ...(typeof source.config.rootPath === "string" ? { rootPath: source.config.rootPath } : {}),
    ...(credentialRef ? { credentialRef } : {}),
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
      ...(source.credentialRef ? { credentialRef: source.credentialRef } : {}),
    },
  };
}

async function buildDefaultService(): Promise<FoldSourcesService> {
  return createFoldSourcesService({
    async resolveProject(value) {
      const { resolveProjectIdByIdOrName } = await import("easy/plugin-sdk/projects");
      return resolveProjectIdByIdOrName(value);
    },

    async listProjects() {
      const { listProjects } = await import("easy/plugin-sdk/projects");
      return listProjects().map((project) => ({ id: project.id, name: project.name }));
    },

    async listAgentProjectIds(agentId) {
      const { listProjectsForEntity } = await import("easy/plugin-sdk/projects");
      return listProjectsForEntity("agent", agentId).map((project) => project.id);
    },

    async listManualSources(input) {
      const { listManualFoldSourcesPage } = await import("easy/plugin-sdk/context-sources");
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
      const { getManualFoldSource } = await import("easy/plugin-sdk/context-sources");
      const source = getManualFoldSource(id);
      return source ? toRecord(source) : null;
    },

    async findSourceByIdentity(endpointUrl, foldProjectId) {
      const { findFoldSourceByIdentity } = await import("easy/plugin-sdk/context-sources");
      const source = findFoldSourceByIdentity(endpointUrl, foldProjectId);
      return source ? toRecord(source) : null;
    },

    async createOrPromoteManualSource(source, linkProjectId) {
      const { createOrPromoteManualFoldSource } = await import("easy/plugin-sdk/context-sources");
      createOrPromoteManualFoldSource(
        storeInput(source),
        linkProjectId ? { projectId: linkProjectId } : undefined,
      );
    },

    async upsertManualSource(source) {
      const { updateManualFoldSource } = await import("easy/plugin-sdk/context-sources");
      const { id: _id, ...input } = storeInput(source);
      updateManualFoldSource(source.id, input);
      const { clearFoldSourceClientCache } = await import("easy/plugin-sdk/easy-context-sources");
      clearFoldSourceClientCache(source.id);
    },

    async setSourceLinkedToProject(sourceId, projectId, linked) {
      const { addProjectSources, removeProjectSources } = await import("easy/plugin-sdk/easy-context-sources");
      if (linked) addProjectSources(projectId, [sourceId]);
      else removeProjectSources(projectId, [sourceId]);
    },

    async listSourceProjectIds(sourceId) {
      const { listFoldSourceProjectLinks } = await import("easy/plugin-sdk/context-sources");
      return listFoldSourceProjectLinks(sourceId).map((link) => link.projectId);
    },

    async deleteManualSource(id) {
      const { deleteManualFoldSource } = await import("easy/plugin-sdk/context-sources");
      deleteManualFoldSource(id);
    },

    async isResourceDerivedSource(sourceId) {
      return (await resourceDerivedSourceIds()).has(sourceId);
    },

    async listResourceDerivedSourceIds() {
      return resourceDerivedSourceIds();
    },

    async hasCredential(sourceId) {
      const { hasFoldSourceCredential } = await import("easy/plugin-sdk/easy-fold");
      return hasFoldSourceCredential(sourceId);
    },

    async listCredentialSourceIds(sourceIds) {
      const { listFoldSourceCredentialIds } = await import("easy/plugin-sdk/easy-fold");
      return listFoldSourceCredentialIds(sourceIds);
    },

    async linkCredential(sourceId, credentialRef, projectId) {
      const { linkFoldSourceCredential } = await import("easy/plugin-sdk/easy-fold");
      const linked = await linkFoldSourceCredential(sourceId, credentialRef, projectId);
      const { clearFoldSourceClientCache } = await import("easy/plugin-sdk/easy-context-sources");
      clearFoldSourceClientCache(sourceId);
      return { grantCreated: linked.grantCreated };
    },

    async unlinkCredential(sourceId, credentialRef) {
      const { revokeFoldSourceCredentialGrant } = await import("easy/plugin-sdk/easy-fold");
      await revokeFoldSourceCredentialGrant(sourceId, credentialRef);
      const { clearFoldSourceClientCache } = await import("easy/plugin-sdk/easy-context-sources");
      clearFoldSourceClientCache(sourceId);
    },

    async deleteLegacyCredential(sourceId) {
      const { deleteFoldSourceCredential } = await import("easy/plugin-sdk/easy-fold");
      await deleteFoldSourceCredential(sourceId);
      const { clearFoldSourceClientCache } = await import("easy/plugin-sdk/easy-context-sources");
      clearFoldSourceClientCache(sourceId);
    },

    async probeFoldProject(input) {
      const { withFoldSourceCredential } = await import("easy/plugin-sdk/easy-fold");
      const { FoldClient } = await import("easy/plugin-sdk/easy-fold");
      return withFoldSourceCredential(
        input.sourceId,
        input.credentialRef,
        input.projectId,
        (credential) =>
          new FoldClient(input.endpointUrl, credential).getProject(input.foldProjectId),
      );
    },

    async emitUpdated(projectIds, payload) {
      const { emitContextConnectionsUpdated } = await import("easy/plugin-sdk/easy-domain-events");
      emitContextConnectionsUpdated(projectIds, { ...payload, entityType: "source" });
    },
  });
}

export function getFoldSourcesService(): Promise<FoldSourcesService> {
  singleton ??= buildDefaultService();
  return singleton;
}
