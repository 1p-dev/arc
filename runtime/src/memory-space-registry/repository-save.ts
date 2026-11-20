/**
 * The save entry of a repository space (Frank, 2026-11-20; private-repo/
 * 1p/plans/memory-space-providers/sections/10-one-registry-of-memory-spaces.md,
 * "Saving to a repository space"): `save_memory` names the space under this
 * system, as it does every system, and still only routes and points. The
 * writer files its own note in its own checkout of the repository, by the
 * `repository-memory` skill; nothing here writes to a repository.
 *
 * One system for each repository and branch, because its one line names them.
 * The repository's facts are read strictly where they enter
 * (`memory-providers/repository-facts.ts`), since they reach this line.
 */

import { repositoryName, type RepositoryFacts } from "../memory-providers/repository-facts.js";
import type { SaveSystem } from "../memory-save/types.js";

/** The platform skill a writer follows to save to a repository space. */
export const REPOSITORY_MEMORY_SKILL = "repository-memory";

/** How to save to this space when it is a repository space, else undefined. */
export function repositorySaveSystem(space: { kind?: string; repository?: RepositoryFacts }): SaveSystem | undefined {
  if (space.kind !== "repository" || !space.repository) {
    return undefined;
  }
  const name = repositoryName(space.repository);
  const branch = space.repository.branch;
  // The branch in full, so a push to it can never be read as one to a tag (`repository-facts.ts`).
  const target = branch ? `\`refs/heads/${branch}\`` : "the branch its Fold Community project indexes";
  return {
    id: `repository:${name}${branch ? `@${branch}` : ""}`,
    name: `the ${name} repository's engram`,
    outside: true,
    how: `Load the \`${REPOSITORY_MEMORY_SKILL}\` skill and follow it: in your own checkout of ${name}, file the note in the repository's engram folder, commit only paths inside it, then rebase and push to ${target}, never forced. With no checkout of it, file the note to its engram inbox through a harness that has one, or tell the operator.`,
  };
}
