/**
 * Whether a project link or an every-project link may name a memory space by
 * itself: a shared space of the instance's own, or a connected one. An agent's
 * primary space follows its owner and is never linked on its own (the rule
 * `projects/workspace-scope.ts` applies to project resources). By registry id
 * only, exactly.
 *
 * Reads the two stores directly, without the registry's list, so the project
 * store's link guard asks it without loading the Memory Space registry.
 */

import { getOrchestrationDb, sqlParams } from "../player-one-db/orchestration-store.js";
import { readStoredMemorySpace } from "./store.js";

export function isLinkableMemorySpaceId(id: string): boolean {
  const row = getOrchestrationDb()
    .prepare("SELECT space_kind, owner_agent_id FROM memory_systems WHERE memory_id = ?")
    .get(...sqlParams(id)) as { space_kind: string | null; owner_agent_id: string | null } | undefined;
  if (row) {
    return row.space_kind === "shared" && !row.owner_agent_id;
  }
  return readStoredMemorySpace(id)?.kind === "connected";
}
