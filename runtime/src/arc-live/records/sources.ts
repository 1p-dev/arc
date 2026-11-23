/**
 * Where `arc.records.list` looks, from the stores that already say it: the
 * chat's project (`session_projects`), the repositories its connected memory
 * spaces index (a repository space's facts, `memory-space-registry`), and the
 * folders of the project's OWN workspaces (its workspace links and its default
 * workspace; never an inherited, global or another project's one). No new
 * setting: the record repo is the checkout found there whose origin matches.
 */

import { realpathSync } from "node:fs";
import type { KnownCredential } from "../../infra/exec-output-redaction.js";
import type { AgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import type { RepositoryFacts } from "../../memory-providers/repository-facts.js";

export type RecordsSources = {
  /** The project a chat is in. */
  projectOf: (sessionKey: string) => string;
  /** The repositories the project's connected memory spaces index. */
  repositoriesOf: (projectId: string) => RepositoryFacts[];
  /** The real paths of the project's own workspaces' folders. */
  workspacesOf: (projectId: string) => Promise<string[]>;
  /** The stored secrets a tool result is masked for (`agents/tool-result-mask/secrets.ts`). */
  secrets: () => Promise<readonly KnownCredential[]>;
  /** The gateway's protected paths (`infra/agent-protected-path.ts`). */
  protectedPaths: () => AgentProtectedPathPolicy;
};

/** The ids of a project's own workspaces: its links, then its default, each once. */
export function ownWorkspaceIds(params: {
  linkedIds: readonly string[];
  defaultWorkspaceId: string | null | undefined;
}): string[] {
  const ids = [...params.linkedIds, ...(params.defaultWorkspaceId ? [params.defaultWorkspaceId] : [])];
  return [...new Set(ids)];
}

/** The repositories among a project's memory connections, by the spaces' own facts. */
export function repositoriesOfConnections(
  memoryIds: readonly string[],
  spaceOf: (id: string) => { kind: string; repository?: RepositoryFacts } | null | undefined,
): RepositoryFacts[] {
  return memoryIds.flatMap((id) => {
    const space = spaceOf(id);
    return space?.kind === "repository" && space.repository ? [space.repository] : [];
  });
}

function realOrNull(dir: string): string | null {
  try {
    return realpathSync(dir);
  } catch {
    return null;
  }
}

export async function defaultRecordsSources(): Promise<RecordsSources> {
  const [projects, memory, registry, workspaces, mask, protectedPath] = await Promise.all([
    import("../../projects/store.js"),
    import("../../projects/memory-connections.js"),
    import("../../memory-space-registry/registry.js"),
    import("../../workspaces/manager.js"),
    import("../../agents/tool-result-mask/secrets.js"),
    import("../../infra/agent-protected-path.js"),
  ]);
  return {
    projectOf: (sessionKey) => projects.getSessionProjectId(sessionKey),
    repositoriesOf: (projectId) => {
      const spaces = new Map(registry.listMemorySpaces().map((space) => [space.id, space]));
      const ids = memory.resolveMemoryConnections({ projectId }).map((link) => link.memoryId);
      return repositoriesOfConnections(ids, (id) => spaces.get(id));
    },
    workspacesOf: async (projectId) => {
      const ids = ownWorkspaceIds({
        linkedIds: projects.listLinksForProject(projectId, "workspace").map((link) => link.entityId),
        defaultWorkspaceId: projects.getProject(projectId)?.defaultWorkspaceId,
      });
      const dirs: string[] = [];
      for (const id of ids) {
        const found = await workspaces.workspaceGet(id);
        const real = found?.localPath ? realOrNull(found.localPath) : null;
        if (real) {
          dirs.push(real);
        }
      }
      return dirs;
    },
    secrets: () => mask.maskableSecrets(),
    protectedPaths: () => protectedPath.keptAgentProtectedPathPolicy(),
  };
}
