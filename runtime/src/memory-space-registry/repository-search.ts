/**
 * A repository space is searched only when named, unless a project switches
 * it to automatic (Frank, 2026-11-20; private-repo/1p/plans/
 * memory-space-providers/sections/10-one-registry-of-memory-spaces.md,
 * "Attached, and searched automatically"): a repository is large, and a
 * search takes at most eight semantic sources, so one joining every search
 * would crowd out the sources needed every turn.
 *
 * It is a rule the search reads, not rows written when the space is attached:
 * with no setting on the project or a level above, a repository space is
 * named-only and every other item automatic (`readNamedOnlyItemIds`), so a
 * project made after the attach, or one reached through an every-project
 * link, is no different. The operator switches a project to automatic on its
 * Knowledge page, or main with `memory_accounts` `update`, which stores
 * `auto` outright for a repository space (`knowledge-inheritance-update.ts`).
 */

import { readNamedOnlyItemIds } from "../projects/knowledge-inheritance.js";
import { listStoredMemorySpaces, readStoredMemorySpace } from "./store.js";

/** The memory spaces searched only when named until a project switches them: the repository spaces. */
export function namedByDefaultMemoryIds(): Set<string> {
  return new Set(listStoredMemorySpaces().flatMap((space) => (space.kind === "repository" ? [space.id] : [])));
}

/** Whether this memory space, by its registry id, is searched only when named until a project switches it. */
export function memorySearchedOnlyWhenNamedByDefault(memoryId: string): boolean {
  return readStoredMemorySpace(memoryId)?.kind === "repository";
}

/** The memory spaces this project searches only when a call names them, by the one rule. */
export function readNamedOnlyMemoryIds(projectId: string): Set<string> {
  return readNamedOnlyItemIds(projectId, "memory", namedByDefaultMemoryIds());
}
