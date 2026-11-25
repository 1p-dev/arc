/**
 * `RecordsSources` over the gateway's own stores: the lazy-loading boundary of
 * `sources.ts`, which imports this file only when a call first needs it.
 */

import { realpathSync } from "node:fs";
import { maskableSecrets } from "../../agents/tool-result-mask/secrets.js";
import { keptAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import { listMemorySpaces } from "../../memory-space-registry/registry.js";
import { resolveMemoryConnections } from "../../projects/memory-connections.js";
import { getProject, getSessionProjectId, listLinksForProject } from "../../projects/store.js";
import { workspaceGet } from "../../workspaces/manager.js";
import { ownWorkspaceIds, type RecordsSources, repositoriesOfConnections } from "./sources.js";

function realOrNull(dir: string): string | null {
  try {
    return realpathSync(dir);
  } catch {
    return null;
  }
}

export function recordsSourcesFromStores(): RecordsSources {
  return {
    projectOf: (sessionKey) => getSessionProjectId(sessionKey),
    repositoriesOf: (projectId) => {
      const spaces = new Map(listMemorySpaces().map((space) => [space.id, space]));
      const ids = resolveMemoryConnections({ projectId }).map((link) => link.memoryId);
      return repositoriesOfConnections(ids, (id) => spaces.get(id));
    },
    workspacesOf: async (projectId) => {
      const ids = ownWorkspaceIds({
        linkedIds: listLinksForProject(projectId, "workspace").map((link) => link.entityId),
        defaultWorkspaceId: getProject(projectId)?.defaultWorkspaceId,
      });
      const dirs: string[] = [];
      for (const id of ids) {
        const found = await workspaceGet(id);
        const real = found?.localPath ? realOrNull(found.localPath) : null;
        if (real) {
          dirs.push(real);
        }
      }
      return dirs;
    },
    secrets: () => maskableSecrets(),
    protectedPaths: () => keptAgentProtectedPathPolicy(),
  };
}
