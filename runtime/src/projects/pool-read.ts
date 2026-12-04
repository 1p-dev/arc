/**
 * Lightweight read-only project pool helpers for the hot routing path (`active-pool.ts`,
 * `chat-context.ts`). Keeps `router.ts` and `plugin-sdk/vault.ts` off the heavy
 * `projects/store.ts` module graph.
 */

import { getPlayerOneDb } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "./types.js";

export function readProjectDefaultPoolId(projectId: string): string | undefined {
  const id = projectId.trim();
  if (!id) {
    return undefined;
  }
  try {
    const row = getPlayerOneDb().prepare("SELECT default_pool_id FROM projects WHERE id = ?").get(id) as
      | { default_pool_id: string | null }
      | undefined;
    return row?.default_pool_id?.trim() || undefined;
  } catch {
    return undefined;
  }
}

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
    return id && id !== DEFAULT_PROJECT_ID ? id : undefined;
  } catch {
    return undefined;
  }
}
