/**
 * Lightweight read-only project pool helpers for the hot routing path (`active-pool.ts`,
 * `chat-context.ts`). Keeps `router.ts` and `plugin-sdk/vault.ts` off the heavy
 * `projects/store.ts` module graph.
 */

import { getPlayerOneDb } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "./types.js";

export { DEFAULT_PROJECT_ID };

/**
 * Stands in for the project of a chat whose filing cannot be read. Its pool policy always reads as unavailable, so
 * whatever resolves a pool with it stops, where no project at all would mean the Default Project and its pool.
 */
export const UNREADABLE_PROJECT_ID = "__unreadable__";

export const PROJECT_POOL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/;

export type StoredAllowedPools = { state: "none" } | { state: "list"; poolIds: string[] } | { state: "unreadable" };

/**
 * A project's stored allowed pools (`allowed_pools_json`). Anything but a list of pool ids is unreadable, never "no
 * list": with no list, the Default Pool may pay.
 */
export function readStoredAllowedPools(raw: string | null | undefined): StoredAllowedPools {
  if (!raw) {
    return { state: "none" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "unreadable" };
  }
  if (!Array.isArray(parsed)) {
    return { state: "unreadable" };
  }
  const poolIds = new Set<string>();
  for (const item of parsed) {
    const poolId = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (!PROJECT_POOL_ID_PATTERN.test(poolId)) {
      return { state: "unreadable" };
    }
    poolIds.add(poolId);
  }
  return { state: "list", poolIds: [...poolIds] };
}

/** What a restore writes for a project whose allowed pools could not be read: still unreadable, never "no list". */
export const UNREADABLE_ALLOWED_POOLS_JSON = JSON.stringify("unreadable");

function allowedPoolsOrThrow(raw: string | null): string[] | undefined {
  const stored = readStoredAllowedPools(raw);
  if (stored.state === "unreadable") {
    throw new Error("the project's allowed pools are not a list of pool ids");
  }
  return stored.state === "list" ? stored.poolIds : undefined;
}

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
      const allowedPools = allowedPoolsOrThrow(row.allowed_pools_json);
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
  if (id === UNREADABLE_PROJECT_ID) {
    return { status: "unavailable", error: "the chat's project could not be read" };
  }
  try {
    const row = getPlayerOneDb()
      .prepare("SELECT default_pool_id, allowed_pools_json FROM projects WHERE id = ?")
      .get(id) as { default_pool_id: string | null; allowed_pools_json: string | null } | undefined;
    if (!row) {
      return { status: "absent" };
    }
    const defaultPoolId = row.default_pool_id?.trim() || undefined;
    const allowedPools = allowedPoolsOrThrow(row.allowed_pools_json);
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
  if (id === UNREADABLE_PROJECT_ID) {
    return { status: "unavailable", error: "the chat's project could not be read" };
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
 * A read that fails gives `UNREADABLE_PROJECT_ID`, so the chat's pool reads as unreadable too.
 */
export function readSessionProjectId(sessionKeyValue: string): string | undefined {
  try {
    return readSessionProjectIdStrict(sessionKeyValue);
  } catch {
    return UNREADABLE_PROJECT_ID;
  }
}

export type AgentProjectIdsReadResult =
  | { status: "ok"; projectIds: string[] }
  | { status: "unavailable"; error?: string };

/**
 * Strict read of an agent's explicit project memberships (`project_links`),
 * returning an empty array when unlinked (Default Project) and distinguishing
 * DB faults so scoped-legacy checks fail closed.
 */
export function readAgentProjectIdsStrict(agentIdValue: string): AgentProjectIdsReadResult {
  const agentId = agentIdValue.trim();
  if (!agentId) {
    return { status: "ok", projectIds: [] };
  }
  try {
    const rows = getPlayerOneDb()
      .prepare("SELECT project_id FROM project_links WHERE entity_type = 'agent' AND entity_id = ?")
      .all(agentId) as Array<{ project_id: string | null }>;
    const projectIds = [
      ...new Set(rows.map((row) => row.project_id?.trim()).filter((id): id is string => Boolean(id))),
    ];
    return { status: "ok", projectIds };
  } catch (error) {
    return { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
  }
}
