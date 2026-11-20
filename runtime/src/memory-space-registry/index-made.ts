/**
 * Whether the instance made a Memory Space's index (section 10, "One
 * registry": an index the instance did not make is never deleted from here).
 * The registry records the id of the index the instance created for a space;
 * binding a space to an existing index records nothing, so it is adopted and
 * never becomes the instance's. Deleting a space, an agent or its Fold project
 * asks `memorySpaceIndexMadeHere` before it deletes anything at Fold.
 *
 * Reads the store and orchestration.db directly, so `knowledge/fold-manager.ts`
 * asks without loading the registry's list.
 */

import { getOrchestrationDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { readStoredMemorySpace, setStoredMemorySpaceIndexMade } from "./store.js";

/** Records that the instance made this index for the space, by the space's registry id. */
export function recordMemorySpaceIndexMade(memoryId: string, indexId: string): void {
  setStoredMemorySpaceIndexMade(memoryId, indexId);
}

function memoryIdOf(slug: string): string | null {
  const row = getOrchestrationDb()
    .prepare("SELECT memory_id FROM memory_systems WHERE slug = ?")
    .get(...sqlParams(slug)) as { memory_id: string } | undefined;
  return row?.memory_id ?? null;
}

/**
 * Whether the index a space is bound to now is the one the instance made for
 * it. Fails closed: a space the registry does not hold, an index it never
 * recorded, or a binding to any other index answers false.
 */
export function memorySpaceIndexMadeHere(row: {
  slug: string;
  memory_id?: string;
  fold_project: string | null;
  fold_project_id: string | null;
}): boolean {
  const memoryId = row.memory_id ?? memoryIdOf(row.slug);
  const made = memoryId ? readStoredMemorySpace(memoryId)?.indexMade : null;
  if (!made) {
    return false;
  }
  return made === row.fold_project_id || (!row.fold_project_id && made === row.fold_project);
}
