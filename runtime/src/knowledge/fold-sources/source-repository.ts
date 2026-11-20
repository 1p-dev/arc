/**
 * The git repository a Fold source's project indexes, as far as this instance
 * already knows it: what Fold's listing recorded on the source's row
 * (`remoteOwner`, `remoteRepo`, `remoteBranch`, written by the catalogue
 * sync), or in the copy discovery left when the row was made somebody's own.
 * Read strictly, as the repository kind reads it (`repository-facts.ts`).
 * Nothing is asked of Fold for it: it only words a refusal's step
 * (`shared-source-refusal.ts`).
 */

import { readRepositoryFacts, type RepositoryFacts } from "../../memory-providers/repository-facts.js";

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function repositoryOfSourceConfig(config: Record<string, unknown>): RepositoryFacts | null {
  const discovered = recordOf(recordOf(config.discovered)?.config);
  for (const facts of [config, discovered]) {
    const read = facts
      ? readRepositoryFacts({ owner: facts.remoteOwner, repo: facts.remoteRepo, branch: facts.remoteBranch })
      : null;
    if (read) {
      return read;
    }
  }
  return null;
}
