/**
 * One Fold source as a search source: a Memory Space or a Fold project, served
 * by Fold Community or by Fold. Which sources a caller may search is the
 * policy's decision (`plan.ts`), made before any kind is asked; a kind only
 * says which of them it serves.
 */

import type { ContextSource } from "../../../context-sources/service.js";
import { memoryConnectionOf } from "../../../memory-providers/accounts/connection.js";
import { providerFor } from "../../../memory-providers/registry.js";
import { foldSourceSlug, searchFoldSource } from "../../context-search-providers.js";
import { DEFAULT_FOLD_TIMEOUT_MS } from "../../context-search-shared.js";
import type { SearchCaller, SearchSource } from "../types.js";

/** Whether this Fold source is a memory: a Memory Space on the instance, or a
 *  memory connected from a memory account (a fold space, a project on a Fold
 *  Community server), rather than a Fold project. */
export function isMemorySpaceSource(caller: SearchCaller, source: ContextSource): boolean {
  return (
    caller.resourceSnapshot.memoryProvenanceByFoldSlug.has(foldSourceSlug(source)) ||
    memoryConnectionOf(source.config) !== null
  );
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
    search: (query, limit) =>
      searchFoldSource(
        source,
        query.query ?? "",
        limit,
        query.after,
        query.before,
        { timeoutMs: deadlineMs, admitWithinMs: caller.admitWithinMs },
        caller.profile.foldCeilings,
      ),
  };
}
