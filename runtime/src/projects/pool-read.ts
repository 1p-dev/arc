/**
 * Lightweight read-only project pool helpers for the hot routing path (`active-pool.ts`,
 * `chat-context.ts`). Keeps `router.ts` and `plugin-sdk/vault.ts` off the heavy
 * `projects/store.ts` module graph.
 */

import { getPlayerOneDb } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "./types.js";

export { DEFAULT_PROJECT_ID };

export type ProjectPoolReadResult =
  | { status: "present"; poolId: string }
  | { status: "absent" }
  | { status: "unavailable"; error?: string };

/**
 * Strict read of a project's `default_pool_id`, distinguishing absent from DB
 * read errors so active-pool resolution fails closed on DB faults.
 */
export function readProjectDefaultPoolIdStrict(projectId: string): ProjectPoolReadResult {
  const id = projectId.trim();
  if (!id) {
    return { status: "absent" };
  }
  try {
    const row = getPlayerOneDb().prepare("SELECT default_pool_id FROM projects WHERE id = ?").get(id) as
      | { default_pool_id: string | null }
      | undefined;
    const poolId = row?.default_pool_id?.trim();
    return poolId ? { status: "present", poolId } : { status: "absent" };
  } catch (error) {
    return { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
  }
}

export function readProjectDefaultPoolId(projectId: string): string | undefined {
  const res = readProjectDefaultPoolIdStrict(projectId);
  return res.status === "present" ? res.poolId : undefined;
}

/**
 * Read a session's explicit row from `session_projects`, preserving an explicit
 * `DEFAULT_PROJECT_ID` assignment while returning `undefined` when no row exists.
 */
export function readSessionProjectId(sessionKeyValue: string): string | undefined {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) {
    return undefined;
  }
  try {
    const row = getPlayerOneDb()
      .prepare("SELECT project_id FROM session_projects WHERE session_key = ?")
      .get(sessionKey) as { project_id: string } | undefined;
    const id = row?.project_id?.trim();
    return id || undefined;
  } catch {
    return undefined;
  }
}
