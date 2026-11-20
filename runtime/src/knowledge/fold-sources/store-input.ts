/**
 * A manual Fold source as the context-sources store keeps it: the row's name,
 * identity and config, in the shape search and the source backend resolver
 * read. A plain source (`default-service.ts`) and a memory's index record
 * (`memory-providers/accounts/index-record-write.ts`) are written in it alike.
 */

import type { ManualFoldSourceWrite } from "./service.js";

export function foldSourceStoreInput(source: ManualFoldSourceWrite) {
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
