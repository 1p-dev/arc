/**
 * Shared writer for project account pool bindings (`ProjectRecord.defaultPoolId`
 * and `ProjectRecord.allowedPools`).
 *
 * One store, one validation path: called by both the gateway RPC
 * `pools.assignProject` (`gateway/server-methods/pools.ts`) and approved
 * `pool-assign` confirmation cards (`agents/routing/pool-assign-request.ts`).
 */

import { getProject, type Project, updateProject } from "../../projects/store.js";
import { finishOperatorPoolsWrite } from "./pool-operator-write.js";
import { DEFAULT_ACCOUNT_POOL_ID, normalizeAccountPoolId, readAccountPool } from "./pools-store.js";

export type AssignProjectAccountPoolsInput = {
  projectId: unknown;
  allowedPools?: unknown;
  defaultPoolId?: unknown;
};

export type AssignProjectAccountPoolsResult =
  | {
      ok: true;
      project: Project;
      projectId: string;
      defaultPoolId: string | null | undefined;
      allowedPools: string[] | null | undefined;
    }
  | {
      ok: false;
      code: "invalid_request" | "unavailable";
      message: string;
    };

export type AssignProjectAccountPoolsDeps = {
  getProject?: typeof getProject;
  updateProject?: typeof updateProject;
  readAccountPool?: typeof readAccountPool;
  finishWrite?: () => void;
};

type ProjectPools = { defaultPoolId?: string | null; allowedPools?: readonly string[] | null };

/**
 * The pool a project's chats use once a change to its pools is made, whether or not it is on this Arc (Rule 4,
 * `resolveSessionPoolChoice`): its default pool, else its first allowed one, else Default Pool. A field the change
 * leaves out stays as the project has it.
 */
export function projectPoolIdAfter(project: ProjectPools, change: ProjectPools): string {
  const defaultPoolId = change.defaultPoolId === undefined ? project.defaultPoolId : change.defaultPoolId;
  const allowedPools = change.allowedPools === undefined ? project.allowedPools : change.allowedPools;
  return defaultPoolId || allowedPools?.[0] || DEFAULT_ACCOUNT_POOL_ID;
}

export function formatProjectPoolMissingMessage(projectLabel: string, poolId: string): string {
  return (
    `Account pool "${poolId}" isn't on this Arc, and project ${projectLabel}'s chats would still use it, so they would stay paused. ` +
    "Ask again with poolId too: the id of a pool on this Arc for them to use."
  );
}

function poolExists(poolId: string, readPool: typeof readAccountPool): boolean {
  if (poolId === DEFAULT_ACCOUNT_POOL_ID) {
    return true;
  }
  return Boolean(readPool(poolId));
}

/**
 * Validate and persist `defaultPoolId` and/or `allowedPools` onto a project.
 *
 * Semantics match `pools.assignProject`:
 * - `undefined` leaves that field untouched.
 * - `null` (or `""` for `defaultPoolId`, or `[]` for `allowedPools`) clears that
 *   field: without `defaultPoolId` chats use the first allowed pool; without
 *   `allowedPools` only `defaultPoolId` is allowed; with neither, Default Pool.
 * - Non-empty pool IDs are normalized and checked against `account_pools`.
 */
export function assignProjectAccountPools(
  input: AssignProjectAccountPoolsInput,
  deps: AssignProjectAccountPoolsDeps = {},
): AssignProjectAccountPoolsResult {
  const projectId = typeof input.projectId === "string" ? input.projectId.trim() : "";
  if (!projectId) {
    return { ok: false, code: "invalid_request", message: "pools.assignProject requires projectId." };
  }

  const readProject = deps.getProject ?? getProject;
  const writeProject = deps.updateProject ?? updateProject;
  const readPool = deps.readAccountPool ?? readAccountPool;

  try {
    const project = readProject(projectId);
    if (!project) {
      return { ok: false, code: "invalid_request", message: `Project "${projectId}" does not exist.` };
    }

    let allowedPools: string[] | null | undefined;
    if (input.allowedPools !== undefined) {
      if (input.allowedPools === null) {
        allowedPools = null;
      } else if (!Array.isArray(input.allowedPools)) {
        return {
          ok: false,
          code: "invalid_request",
          message: "allowedPools must be an array of pool IDs or null.",
        };
      } else {
        const normalized: string[] = [];
        for (const rawId of input.allowedPools) {
          let poolId: string;
          try {
            poolId = normalizeAccountPoolId(rawId);
          } catch {
            return {
              ok: false,
              code: "invalid_request",
              message: `Invalid pool ID in allowedPools: ${String(rawId)}`,
            };
          }
          if (!poolExists(poolId, readPool)) {
            return {
              ok: false,
              code: "invalid_request",
              message: `Account pool "${poolId}" does not exist.`,
            };
          }
          if (!normalized.includes(poolId)) {
            normalized.push(poolId);
          }
        }
        allowedPools = normalized.length > 0 ? normalized : null;
      }
    }

    let defaultPoolId: string | null | undefined;
    if (input.defaultPoolId !== undefined) {
      if (input.defaultPoolId === null || input.defaultPoolId === "") {
        defaultPoolId = null;
      } else {
        try {
          defaultPoolId = normalizeAccountPoolId(input.defaultPoolId);
        } catch {
          return { ok: false, code: "invalid_request", message: "Invalid defaultPoolId." };
        }
        if (!poolExists(defaultPoolId, readPool)) {
          return {
            ok: false,
            code: "invalid_request",
            message: `Account pool "${defaultPoolId}" does not exist.`,
          };
        }
      }
    }

    const updated = writeProject(projectId, {
      ...(allowedPools !== undefined ? { allowedPools } : {}),
      ...(defaultPoolId !== undefined ? { defaultPoolId } : {}),
    });
    (deps.finishWrite ?? (() => finishOperatorPoolsWrite()))();

    return {
      ok: true,
      project: updated,
      projectId,
      defaultPoolId,
      allowedPools,
    };
  } catch (err) {
    return { ok: false, code: "unavailable", message: String(err) };
  }
}
