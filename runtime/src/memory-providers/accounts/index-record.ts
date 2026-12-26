/**
 * Whether a connected memory's index record is still the memory's own: the
 * one Fold source a connect may take again, and a disconnect or a later
 * connect from another address may delete. Only a source the instance made
 * for this memory is ever deleted from here (section 10, "One registry"), and
 * never one that projects have since linked as a source of their own: while a
 * memory waited to be connected again its record looked like any source, and
 * a project that searches it now makes it somebody's.
 *
 * A record kept from before the registry recorded which one the connect made
 * (`indexMade` empty) counts as made for the memory, as it always has, unless
 * a project links it.
 */

import { countFoldSourceProjectLinks } from "../../context-sources/store.js";
import { isAccountMemorySpaceKind, type StoredMemorySpace } from "../../memory-space-registry/store.js";

/** The index record a connect of this space takes again, or null when it has none of its own. */
export function ownIndexRecordOf(row: StoredMemorySpace | null): string | null {
  return row && indexRecordIsTheMemorys(row, row.indexSource) ? row.indexSource : null;
}

export function indexRecordIsTheMemorys(row: StoredMemorySpace | null, sourceId: string | null): boolean {
  if (!row || !sourceId || !isAccountMemorySpaceKind(row.kind) || row.indexSource !== sourceId) {
    return false;
  }
  if (row.indexMade !== null && row.indexMade !== sourceId) {
    return false;
  }
  return countFoldSourceProjectLinks(sourceId) === 0;
}
