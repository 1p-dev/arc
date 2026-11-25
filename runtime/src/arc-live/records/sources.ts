/**
 * Where `arc.records.list` looks, from the stores that already say it: the
 * chat's project (`session_projects`), the repositories its connected memory
 * spaces index (a repository space's facts, `memory-space-registry`), and the
 * folders of the project's OWN workspaces (its workspace links and its default
 * workspace; never an inherited, global or another project's one). No new
 * setting: the record repo is the checkout found there whose origin matches.
 */

import type { AgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import type { KnownCredential } from "../../infra/exec-output-redaction.js";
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
  /** The clock, in milliseconds, for the short-lived caches (`cache.ts`); the system clock when absent. */
  now?: () => number;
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

/**
 * The stores' own answers. They are heavy to load and a call that reads no
 * records needs none of them, so they load when first asked, through the
 * `sources.runtime.ts` boundary (`runtime/AGENTS.md`: no dynamic import of a
 * module the build also imports statically).
 */
export async function defaultRecordsSources(): Promise<RecordsSources> {
  return (await import("./sources.runtime.js")).recordsSourcesFromStores();
}
