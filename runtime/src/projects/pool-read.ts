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

export type ProjectPoolPolicyReadResult =
  | { status: "present"; defaultPoolId?: string; allowedPools?: string[] }
  | { status: "absent" }
  | { status: "unavailable"; error?: string };

export type ProjectPoolBinding = {
  id: string;
  name: string;
  defaultPoolId?: string;
  allowedPools?: string[];
};

export type ProjectPoolBindingsReadResult =
  | { status: "present"; projects: ProjectPoolBinding[] }
  | { status: "unavailable"; error?: string };

/**
 * Strict read of every project's pool bindings (`default_pool_id` and `allowed_pools_json`),
 * distinguishing an empty/present table from DB/JSON faults so callers can resolve project names
 * without pulling in the heavy `projects/store.ts` module graph.
 */
export function listProjectPoolBindingsStrict(): ProjectPoolBindingsReadResult {
  try {
    const rows = getPlayerOneDb()
      .prepare("SELECT id, name, default_pool_id, allowed_pools_json FROM projects ORDER BY id ASC")
      .all() as Array<{
      id: string;
      name: string;
      default_pool_id: string | null;
      allowed_pools_json: string | null;
    }>;
    const projects: ProjectPoolBinding[] = rows.map((row) => {
      const defaultPoolId = row.default_pool_id?.trim().toLowerCase() || undefined;
      let allowedPools: string[] | undefined;
      if (row.allowed_pools_json) {
        const parsed: unknown = JSON.parse(row.allowed_pools_json);
        if (Array.isArray(parsed)) {
          allowedPools = parsed
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .map((v) => v.trim().toLowerCase());
        }
      }
      return {
        id: row.id,
        name: row.name.trim() || row.id,
        ...(defaultPoolId ? { defaultPoolId } : {}),
        ...(allowedPools && allowedPools.length > 0 ? { allowedPools } : {}),
      };
    });
    return { status: "present", projects };
  } catch (error) {
    return { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Strict read of a project's `default_pool_id` and `allowed_pools_json`,
 * distinguishing absent from DB/JSON faults so callers fail closed on errors.
 */
export function readProjectPoolPolicyStrict(projectId: string): ProjectPoolPolicyReadResult {
  const id = projectId.trim();
  if (!id) {
    return { status: "absent" };
  }
  try {
    const row = getPlayerOneDb()
      .prepare("SELECT default_pool_id, allowed_pools_json FROM projects WHERE id = ?")
      .get(id) as { default_pool_id: string | null; allowed_pools_json: string | null } | undefined;
    if (!row) {
      return { status: "absent" };
    }
    const defaultPoolId = row.default_pool_id?.trim() || undefined;
    let allowedPools: string[] | undefined;
    if (row.allowed_pools_json) {
      const parsed: unknown = JSON.parse(row.allowed_pools_json);
      if (Array.isArray(parsed)) {
        allowedPools = parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
      }
    }
    return {
      status: "present",
      ...(defaultPoolId ? { defaultPoolId } : {}),
      ...(allowedPools ? { allowedPools } : {}),
    };
  } catch (error) {
    return { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
  }
}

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
 * Strict read of a session's explicit row from `session_projects`, preserving an
 * explicit `DEFAULT_PROJECT_ID` assignment, returning `undefined` when no row
 * exists, and propagating DB read errors so callers can fail closed.
 */
export function readSessionProjectIdStrict(sessionKeyValue: string): string | undefined {
  const sessionKey = sessionKeyValue.trim();
  if (!sessionKey) {
    return undefined;
  }
  const row = getPlayerOneDb()
    .prepare("SELECT project_id FROM session_projects WHERE session_key = ?")
    .get(sessionKey) as { project_id: string } | undefined;
  const id = row?.project_id?.trim();
  return id || undefined;
}

/**
 * Read a session's explicit row from `session_projects`, preserving an explicit
 * `DEFAULT_PROJECT_ID` assignment while returning `undefined` when no row exists.
 */
export function readSessionProjectId(sessionKeyValue: string): string | undefined {
  try {
    return readSessionProjectIdStrict(sessionKeyValue);
  } catch {
    return undefined;
  }
}
