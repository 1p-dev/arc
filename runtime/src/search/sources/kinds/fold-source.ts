/**
 * One Fold source as a search source: a Memory Space or a Fold project, served
 * by Fold Community or by Fold. Which sources a caller may search is the
 * policy's decision (`plan.ts`), made before any kind is asked; a kind only
 * says which of them it serves.
 */

import { toFoldPath } from "../../../canon/paths.js";
import { type ContextSource, sourceFoldProjectId } from "../../../context-sources/service.js";
import { discoveredFoldProjectRoots } from "../../../context-sources/store.js";
import { foldPathEquals } from "../../../knowledge/fold-path-equals.js";
import { providerFor } from "../../../memory-providers/registry.js";
import { foldSourceSlug, searchFoldSource } from "../../context-search-providers.js";
import { DEFAULT_FOLD_TIMEOUT_MS } from "../../context-search-shared.js";
import { withoutMissingNotes } from "../present-notes.js";
import type { SearchCaller, SearchSource } from "../types.js";

/** Whether this Fold source is a memory space's index, of any kind in the one
 *  registry (a Memory Space on the instance, or one connected from a memory
 *  account), rather than a Fold project. The snapshot holds a binding for each. */
export function isMemorySpaceSource(caller: SearchCaller, source: ContextSource): boolean {
  return (
    caller.resourceSnapshot.memoryProvenanceByFoldSlug.has(foldSourceSlug(source)) ||
    caller.resourceSnapshot.memories.some((binding) => binding.sourceId === source.id)
  );
}

/**
 * The space's folder when its notes can be looked for there, else undefined.
 * An older space can share its agent's workspace index: Fold's paths are then
 * the workspace's, and its other files are not in the space's folder. The
 * folder Fold recorded for the project tells the two apart, compared in Fold's
 * path space and never by statting it.
 */
function folderToJudge(caller: SearchCaller, source: ContextSource): string | undefined {
  const folder = caller.resourceSnapshot.memoryProvenanceBySourceId?.get(source.id)?.indexedRoot;
  if (!folder) {
    return undefined;
  }
  const recorded = discoveredFoldProjectRoots(sourceFoldProjectId(source) ?? "", source.endpointUrl);
  return recorded.every((root) => foldPathEquals(root, toFoldPath(folder))) ? folder : undefined;
}

export function foldSearchSource(caller: SearchCaller, source: ContextSource): SearchSource {
  const deadlineMs = caller.profile.timeout ?? DEFAULT_FOLD_TIMEOUT_MS;
  return {
    ref: source.id,
    ...(caller.sourceRefs.get(source.id) !== source.id ? { shownAs: caller.sourceRefs.get(source.id) } : {}),
    provider: providerFor(source).name,
    bucket: "memory",
    limitName: "fold",
    needs: "query",
    // The backend says whether it can bound by date, and the search refuses a
    // dated call it cannot bound (`searchFoldSource`), with the reason.
    dateFilter: true,
    own: caller.ownSourceIds.has(source.id),
    billed: caller.pickedSourceIds.has(source.id) ? "when-named" : "automatic",
    deadlineMs,
    gated: true,
    search: async (query, limit) =>
      withoutMissingNotes(
        await searchFoldSource(
          source,
          query.query ?? "",
          limit,
          query.after,
          query.before,
          { timeoutMs: deadlineMs, admitWithinMs: caller.admitWithinMs },
          caller.profile.foldCeilings,
        ),
        folderToJudge(caller, source),
        source.id,
      ),
  };
}
