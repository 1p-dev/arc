/**
 * A repository space is attached as searched only when named, by default
 * (Frank, 2026-11-20; private-repo/1p/plans/memory-space-providers/
 * sections/10-one-registry-of-memory-spaces.md, "Attached, and searched
 * automatically"): a repository is large, and a search takes at most eight
 * semantic sources, so one joining every search would crowd out the sources
 * needed every turn. The attach path calls this for each link it makes new;
 * the operator switches a project to automatic on its Knowledge page, or main
 * with `memory_accounts` `update`, and a link that already exists is never
 * set back.
 *
 * In every project there is no project to hold the setting, so it is written
 * on every project at the top of the tree, which the projects below take
 * named from; a top-level project made later searches the space
 * automatically until it is switched.
 */

import { setKnowledgeSetting } from "../projects/knowledge-settings.js";
import { listProjects } from "../projects/store.js";
import type { MemorySpace } from "./registry.js";

/** Sets the space to be searched only when named in these projects, when it is a repository space. */
export function searchRepositoryOnlyWhenNamed(
  space: Pick<MemorySpace, "kind" | "id">,
  projectIds: readonly string[],
): void {
  if (space.kind !== "repository") {
    return;
  }
  for (const projectId of new Set(projectIds)) {
    setKnowledgeSetting({ projectId, itemType: "memory", itemId: space.id, searchMode: "named" });
  }
}

/** The projects at the top of the tree, which every other project is below. */
export function topLevelProjectIds(): string[] {
  return listProjects()
    .filter((project) => !project.parentId)
    .map((project) => project.id);
}
