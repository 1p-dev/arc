import { connectedIndexSourceIds, connectedRowOfSource } from "../../memory-space-registry/registry.js";
import {
  createFoldSourcesService,
  type FoldSourcesService,
  type ManualFoldSourceRecord,
  type ManualFoldSourceWrite,
} from "./service.js";
import { repositoryOfSourceConfig } from "./source-repository.js";
import { optionalFoldSourceCredentialRef } from "./types.js";

let singleton: Promise<FoldSourcesService> | undefined;

/**
 * The sources that belong to a resource and are changed through it: a Memory
 * Space's or Workspace's index, and every connected memory's index record,
 * live or waiting to be connected again. One waiting is still the memory's,
 * never a plain source an agent or a page could change or take.
 */
async function resourceDerivedSourceIds(): Promise<ReadonlySet<string>> {
  const { getContextSourceResourceSourceIds } = await import("../../context-sources/service.js");
  return new Set([...getContextSourceResourceSourceIds(), ...connectedIndexSourceIds()]);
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
  // The one registry says which sources are a connected memory's index record,
  // whether the memory is live or waits to be connected again.
  const connected = connectedRowOfSource(source.id);
  const memory = connected ? { space: connected.id, account: connected.account ?? "" } : null;
  const repository = repositoryOfSourceConfig(source.config);
  return {
    id: source.id,
    displayName: source.name,
    endpointUrl: source.endpointUrl,
    foldProjectId: source.foldProjectId,
    slug: typeof source.config.slug === "string" ? source.config.slug : "",
    ...(typeof source.config.provider === "string" ? { provider: source.config.provider } : {}),
    ...(typeof source.config.rootPath === "string" ? { rootPath: source.config.rootPath } : {}),
    ...(credentialRef ? { credentialRef } : {}),
    ...(source.config.backend === "fold-spaces" ? { backend: "fold-spaces" as const } : {}),
    ...(typeof source.config.controlUrl === "string" ? { controlUrl: source.config.controlUrl } : {}),
    ...(memory ? { memory } : {}),
    ...(repository ? { repository } : {}),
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
      // What the source backend resolver reads for a Fold Space
      // (`foldSpaceSourceConfig`): the backend, the space and its addresses.
      ...(source.backend === "fold-spaces"
        ? {
            backend: source.backend,
            space: source.foldProjectId,
            queryUrl: source.endpointUrl,
            ...(source.controlUrl ? { controlUrl: source.controlUrl } : {}),
          }
        : {}),
    },
  };
}

async function buildDefaultService(): Promise<FoldSourcesService> {
  return createFoldSourcesService({
    async resolveProject(value) {
      const { resolveProjectIdByIdOrName } = await import("../../projects/store.js");
      return resolveProjectIdByIdOrName(value);
    },

    async listProjects() {
      const { listProjects } = await import("../../projects/store.js");
      return listProjects().map((project) => ({ id: project.id, name: project.name }));
    },

    async listAgentProjectIds(agentId) {
      const { listProjectsForEntity } = await import("../../projects/store.js");
      return listProjectsForEntity("agent", agentId).map((project) => project.id);
    },

    async listManualSources(input) {
      const { listManualFoldSourcesPage } = await import("../../context-sources/store.js");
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
      const { getManualFoldSource } = await import("../../context-sources/store.js");
      const source = getManualFoldSource(id);
      return source ? toRecord(source) : null;
    },

    async findSourceByIdentity(endpointUrl, foldProjectId) {
      const { findFoldSourceByIdentity } = await import("../../context-sources/store.js");
      const source = findFoldSourceByIdentity(endpointUrl, foldProjectId);
      return source ? toRecord(source) : null;
    },

    async createOrPromoteManualSource(source, linkProjectId) {
      const { createOrPromoteManualFoldSource } = await import("../../context-sources/store.js");
      createOrPromoteManualFoldSource(storeInput(source), linkProjectId ? { projectId: linkProjectId } : undefined);
    },

    async upsertManualSource(source) {
      const { updateManualFoldSource } = await import("../../context-sources/store.js");
      const { id: _id, ...input } = storeInput(source);
      updateManualFoldSource(source.id, input);
      const { clearFoldSourceClientCache } = await import("../../context-sources/service.js");
      clearFoldSourceClientCache(source.id);
    },

    async setSourceLinkedToProject(sourceId, projectId, linked) {
      const { addProjectSources, removeProjectSources } = await import("../../context-sources/service.js");
      if (linked) {
        addProjectSources(projectId, [sourceId]);
      } else {
        removeProjectSources(projectId, [sourceId]);
      }
    },

    async listSourceProjectIds(sourceId) {
      const { listFoldSourceProjectLinks } = await import("../../context-sources/store.js");
      return listFoldSourceProjectLinks(sourceId).map((link) => link.projectId);
    },

    async deleteManualSource(id) {
      const { deleteManualFoldSource, getFoldSource } = await import("../../context-sources/store.js");
      deleteManualFoldSource(id);
      if (!getFoldSource(id)) {
        // A source nobody discovered is removed outright, and a pass-on or
        // inherited-access setting goes with the source it was for.
        const { deleteKnowledgeSettingsForItem } = await import("../../projects/knowledge-settings.js");
        deleteKnowledgeSettingsForItem("source", id);
      }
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

    async linkCredential(sourceId, credentialRef, projectId) {
      const { linkFoldSourceCredential } = await import("../fold-source-credentials.js");
      const linked = await linkFoldSourceCredential(sourceId, credentialRef, projectId);
      const { clearFoldSourceClientCache } = await import("../../context-sources/service.js");
      clearFoldSourceClientCache(sourceId);
      return { grantCreated: linked.grantCreated };
    },

    async unlinkCredential(sourceId, credentialRef) {
      const { revokeFoldSourceCredentialGrant } = await import("../fold-source-credentials.js");
      await revokeFoldSourceCredentialGrant(sourceId, credentialRef);
      const { clearFoldSourceClientCache } = await import("../../context-sources/service.js");
      clearFoldSourceClientCache(sourceId);
    },

    async deleteLegacyCredential(sourceId) {
      const { deleteFoldSourceCredential } = await import("../fold-source-credentials.js");
      await deleteFoldSourceCredential(sourceId);
      const { clearFoldSourceClientCache } = await import("../../context-sources/service.js");
      clearFoldSourceClientCache(sourceId);
    },

    async probeFoldProject(input) {
      const { withFoldSourceCredential } = await import("../fold-source-credentials.js");
      const { FoldClient } = await import("../fold-client.js");
      const { resolveFoldEndpointCredentialForUrl } = await import("../fold-endpoint-credentials.js");
      // A captured credential wins. Without one, an endpoint this instance
      // registers is opened with the instance's own token, which is what makes
      // a project on our own Fold addable with nothing to paste.
      return withFoldSourceCredential(input.sourceId, input.credentialRef, input.projectId, async (credential) =>
        new FoldClient(
          input.endpointUrl,
          credential || ((await resolveFoldEndpointCredentialForUrl(input.endpointUrl))?.token ?? ""),
        ).getProject(input.foldProjectId),
      );
    },

    async resolveInstanceFoldProject({ endpointUrl, projectRef }) {
      const { resolveFoldEndpointCredentialForUrl } = await import("../fold-endpoint-credentials.js");
      const credential = await resolveFoldEndpointCredentialForUrl(endpointUrl);
      if (!credential) {
        return null;
      }
      const { FoldClient } = await import("../fold-client.js");
      return new FoldClient(endpointUrl, credential.token).getProject(projectRef);
    },

    async refuseSecondWayToSpace(input) {
      const { findSpaceHolder, plainSourceRefusal } = await import("../../memory-providers/accounts/twins.js");
      const holder = await findSpaceHolder(input);
      return holder ? plainSourceRefusal(holder) : null;
    },

    async agentKeyRefusal(input) {
      const { foldSourceAgentKeyRefusal } = await import("./agent-key.js");
      return foldSourceAgentKeyRefusal(input);
    },

    async probeFoldSpace(input) {
      const { withFoldSourceCredential } = await import("../fold-source-credentials.js");
      const { createFoldSpacesClient } = await import("../fold-spaces/client.js");
      return withFoldSourceCredential(input.sourceId, input.credentialRef, input.projectId, (credential) =>
        createFoldSpacesClient({ queryUrl: input.queryUrl, token: async () => credential }).getSpace(input.space),
      );
    },

    async emitUpdated(projectIds, payload) {
      const [{ emitContextConnectionsUpdated }, { withProjectDescendants }] = await Promise.all([
        import("../../infra/domain-events/publishers.js"),
        import("../../projects/ancestry.js"),
      ]);
      // Sub-projects inherit a parent's sources, so their open pages refresh too.
      emitContextConnectionsUpdated(withProjectDescendants(projectIds), { ...payload, entityType: "source" });
    },
  });
}

export function getFoldSourcesService(): Promise<FoldSourcesService> {
  singleton ??= buildDefaultService();
  return singleton;
}
