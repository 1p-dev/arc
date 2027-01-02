/**
 * The save entry of a repository space (Frank, 2026-11-20; private-repo/
 * 1p/plans/memory-space-providers/sections/10-one-registry-of-memory-spaces.md,
 * "Saving to a repository space"): `save_memory` names the space under this
 * system, as it does every system, and still only routes and points. The
 * writer files its own note in its own checkout of the repository, by the
 * `repository-memory` skill; nothing here writes to a repository.
 *
 * One system for each repository and branch, because its one line names them;
 * a list of many says the steps once (`REPOSITORY_SAVE_ENTRY`).
 * The repository's facts are read strictly where they enter
 * (`memory-providers/repository-facts.ts`), since they reach this line.
 */

import { repositoryName, type RepositoryFacts } from "../memory-providers/repository-facts.js";
import type { SaveSystem } from "../memory-save/types.js";

/** The platform skill a writer follows to save to a repository space. */
export const REPOSITORY_MEMORY_SKILL = "repository-memory";

const REPOSITORY_SYSTEM_PREFIX = "repository:";

/**
 * How repository memory works, said once wherever the spaces a save may go to
 * are listed (`save_memory({})`, one repository space's guide, and the MCP's
 * `memory_spaces`): the repository is its own index, so a note holds only what
 * its code doesn't (Frank, 24 Nov 2026: "repos are indexed by themselves: save
 * only what the code doesn't hold").
 */
export const REPOSITORY_MEMORY_NOTE =
  "A repository's memory space is indexed from the repository itself: its code, its docs and its engram folder are searched as they are pushed. So save to one only what its code does not hold (what was tried, why, a trap, a decision), as a note in the repository's own engram folder, never a copy of its code or docs.";

/** Whether a save system is a repository's (`repositorySaveSystem`). */
export function isRepositorySaveSystem(system: { id: string }): boolean {
  return system.id.startsWith(REPOSITORY_SYSTEM_PREFIX);
}

/** How to save to this space when it is a repository space, else undefined. */
export function repositorySaveSystem(space: { kind?: string; repository?: RepositoryFacts }): SaveSystem | undefined {
  if (space.kind !== "repository" || !space.repository) {
    return undefined;
  }
  const { branch } = space.repository;
  const target = { name: repositoryName(space.repository), pushTo: pushTarget(branch) };
  return {
    id: `${REPOSITORY_SYSTEM_PREFIX}${target.name}${branch ? `@${branch}` : ""}`,
    name: `the ${target.name} repository's engram`,
    outside: true,
    how: repositoryHow(target.name, target.pushTo),
    repository: target,
  };
}

/** The branch in full, so a push to it can never be read as one to a tag (`repository-facts.ts`). */
function pushTarget(branch: string | null): string {
  return branch ? `\`refs/heads/${branch}\`` : "the branch its Fold Community project indexes";
}

/** How a note reaches a repository's engram, for one repository or, in a list, for whichever a location names. */
function repositoryHow(checkoutOf: string, pushTo: string): string {
  return `Load the \`${REPOSITORY_MEMORY_SKILL}\` skill and follow it: in your own checkout of ${checkoutOf}, file the note in the repository's engram folder, commit only paths inside it, then rebase and push to ${pushTo}, never forced. With no checkout of it, file the note to its engram inbox through a harness that has one, or tell the operator.`;
}

/**
 * Every repository as one entry, for a list of many: the steps are the same for
 * each, so they are said once and each location names its repository and branch
 * (`SaveSystem.repository`).
 */
export const REPOSITORY_SAVE_ENTRY: SaveSystem = {
  id: "repository",
  name: "a repository's own engram",
  outside: true,
  how: repositoryHow("the repository its location names", "the branch its location names"),
};
