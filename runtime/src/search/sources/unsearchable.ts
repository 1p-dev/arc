/**
 * The memory spaces a search that names none would have asked and could not,
 * said rather than dropped (Frank, 2026-11-20, from a live check on an instance
 * with no Fold, where three spaces with no index answered as "no hits"): the
 * instance's own with no search index here, and connected ones with no index
 * record (or waiting to be connected again). Each group is one entry of the
 * Not searched line, its first few spaces by title and ref and a count of the
 * rest, with the step. The operator's search (`operator-reach.ts`) and an
 * agent's (`policy.ts`) both say it here.
 */

import { memorySpaceRef } from "../../memory-space-registry/ref.js";
import type { ConnectAgainMemorySpace, MemorySpace } from "../../memory-space-registry/registry.js";
import { attachSearchIndexStep, CONNECT_AGAIN_FOR_SEARCH_STEP } from "../../memory-space-registry/search-index-step.js";
import { spaceLabel } from "../../memory-space-registry/space-label.js";
import { namesWithMore } from "../context-search-format.js";

/** How many spaces a group shows before it counts the rest. */
const UNSEARCHABLE_SHOWN = 3;

/**
 * A space as an answer names it: its title beside its ref, else beside the
 * instance's own slug; a connected space with no ref here by its title alone.
 */
export function unsearchableName(space: MemorySpace | ConnectAgainMemorySpace): string {
  if (space.kind === "instance") {
    return spaceLabel(memorySpaceRef(space) ?? space.slug, space.title);
  }
  const ref = memorySpaceRef({ ...space, account: space.account ?? undefined });
  return ref ? spaceLabel(ref, space.title) : JSON.stringify(space.title);
}

/**
 * The entries for the Not searched line: the instance's own spaces with no
 * search index, then the connected ones not connected here, each group one
 * `names (reason: step)` entry, none for an empty group.
 */
export function unsearchableEntries(
  unindexed: readonly MemorySpace[],
  unconnected: ReadonlyArray<MemorySpace | ConnectAgainMemorySpace>,
): string[] {
  const entry = (group: ReadonlyArray<MemorySpace | ConnectAgainMemorySpace>, reason: string): string[] =>
    group.length > 0 ? [`${namesWithMore(group.map(unsearchableName), UNSEARCHABLE_SHOWN)} (${reason})`] : [];
  return [
    ...entry(unindexed, `no search index here, so not searched: ${attachSearchIndexStep()}`),
    ...entry(unconnected, `not connected here, so not searched: ${CONNECT_AGAIN_FOR_SEARCH_STEP}`),
  ];
}
