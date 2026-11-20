/**
 * The id a memory link names a space by: its registry id. A link written in
 * an older form names one of the instance's own spaces by its slug, which is
 * read as that space's registry id, its `memory_id` (section 10, "Existing
 * references keep working"); any other id is kept as it is. Exact match only.
 */
export function memoryLinkId(id: string): string {
  let row: { memory_id: string } | undefined;
  try {
    row = getOrchestrationDb()
      .prepare("SELECT memory_id FROM memory_systems WHERE slug = ? AND memory_id <> slug")
      .get(...sqlParams(id)) as { memory_id: string } | undefined;
  } catch {
    // No instance registry to read: the id is taken as it is.
    return id;
  }
  return row && !readStoredMemorySpace(id) ? row.memory_id : id;
}

/**
 * Whether a project link or an every-project link may name a memory space by
 * itself: a shared space of the instance's own, or one connected from an
 * account (a repository space among them). An agent's
 * primary space follows its owner and is never linked on its own (the rule
 * `projects/workspace-scope.ts` applies to project resources). By registry id
 * only, exactly.
 *
 * Reads the two stores directly, without the registry's list, so the project
 * store's link guard asks it without loading the Memory Space registry.
 */

import { getOrchestrationDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { isAccountMemorySpaceKind, readStoredMemorySpace } from "./store.js";

export function isLinkableMemorySpaceId(id: string): boolean {
  const row = getOrchestrationDb()
    .prepare("SELECT space_kind, owner_agent_id FROM memory_systems WHERE memory_id = ?")
    .get(...sqlParams(id)) as { space_kind: string | null; owner_agent_id: string | null } | undefined;
  if (row) {
    return row.space_kind === "shared" && !row.owner_agent_id;
  }
  return isAccountMemorySpaceKind(readStoredMemorySpace(id)?.kind);
}

/**
 * Whether a slug is the registry id of a memory space other than the one with
 * this memory_id: a connected space's, or another of the instance's own. A
 * slug may look like an id (the slug grammar admits a lowercase uuid), and one
 * that names another space would be read as that space by every caller that
 * names a space (`resolveMemorySpace`), so it is refused at registration and
 * never used to drop links.
 */
export function slugNamesAnotherSpace(slug: string, memoryId?: string): boolean {
  if (slug === memoryId) {
    return false;
  }
  const stored = readStoredMemorySpace(slug);
  if (stored && stored.id !== memoryId) {
    return true;
  }
  return (
    getOrchestrationDb()
      .prepare("SELECT 1 FROM memory_systems WHERE memory_id = ? AND memory_id <> ? LIMIT 1")
      .get(...sqlParams(slug, memoryId ?? "")) !== undefined
  );
}
