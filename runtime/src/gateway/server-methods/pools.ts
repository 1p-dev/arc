/**
 * Gateway RPC handlers for Unified Account Pools (`pools.*`).
 *
 * Wire contract (shared with Admin Accounts & Pools UI):
 * - `pools.list` (READ): `{ pools: Array<AccountPool & { readyCount?: number; accountCount: number }>, defaultPoolId: "default" }`
 * - `pools.create` (WRITE): `{ name?, accountOrder?, disabledKinds?, strategy? }` -> `{ pool: AccountPool }`
 * - `pools.update` (WRITE): `{ id, name?, accountOrder?, disabledKinds?, strategy? }` -> `{ pool: AccountPool }`
 * - `pools.delete` (WRITE): `{ id }` -> `{ ok: true }` (refuses `id === "default"`)
 * - `pools.assignProject` (WRITE): `{ projectId, allowedPools?, defaultPoolId? }` -> `{ ok: true }`
 * - `pools.assignAgent` (WRITE): `{ agentId, poolId }` -> `{ ok: true }`
 */

import { isCredentialExtensionInstalled } from "../../agents/auth-profiles/extension-ready.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isProfileInCooldown } from "../../agents/auth-profiles/usage.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import {
  type AccountPool,
  type AccountPoolStrategy,
  buildDefaultPoolAccountOrder,
  clearAgentPool,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  deleteAccountPool,
  listAccountPools,
  normalizeAccountPoolDisabledKinds,
  normalizeAccountPoolId,
  normalizeAccountPoolOrder,
  normalizeAccountPoolStrategy,
  readAccountPool,
  seedDefaultAccountPoolFromLegacy,
  writeAccountPool,
  writeAgentPool,
} from "../../agents/routing/pools-store.js";
import { readRoutingTable } from "../../agents/routing/store.js";
import { hasTerminalOAuthRefreshEvidence, isOperatorDisableActive } from "../../canon/availability.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getProject, listProjects, updateProject } from "../../projects/store.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";

const log = createSubsystemLogger("gateway/pools");

export type PoolListRow = AccountPool & {
  readyCount?: number;
  accountCount: number;
};

function safeReadAuthStore(): AuthProfileStore | null {
  try {
    return ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  } catch {
    return null;
  }
}

function nonMachineProfileIds(store: AuthProfileStore | null): string[] {
  if (!store?.profiles) {
    return [];
  }
  return Object.entries(store.profiles)
    .filter(([, cred]) => cred.type !== "machine")
    .map(([id]) => id);
}

function countReadyAccounts(accountOrder: readonly string[], store: AuthProfileStore | null, now: number): number {
  if (!store?.profiles) {
    return 0;
  }
  let ready = 0;
  for (const profileId of accountOrder) {
    const cred = store.profiles[profileId];
    if (!cred || cred.type === "machine") {
      continue;
    }
    // The same installed check the availability verdict routes on: an account whose
    // extension is unmounted keeps its pool place but serves nothing.
    if (!isCredentialExtensionInstalled(cred)) {
      continue;
    }
    if (isOperatorDisableActive(store.operatorDisabled?.[profileId], now)) {
      continue;
    }
    if (hasTerminalOAuthRefreshEvidence(store.usageStats?.[profileId]?.oauthRefreshFailure)) {
      continue;
    }
    if (isProfileInCooldown(store, profileId, now)) {
      continue;
    }
    if (isVirtualAccountCredential(cred) && cred.display?.status === "not_serving") {
      continue;
    }
    ready += 1;
  }
  return ready;
}

function synthesizeDefaultPool(store: AuthProfileStore | null): AccountPool {
  let providerOrder: string[] = [];
  try {
    providerOrder = readRoutingTable().providerOrder ?? [];
  } catch {
    providerOrder = [];
  }
  const accountOrder = buildDefaultPoolAccountOrder({
    providerOrder,
    accountOrderByProvider: store?.order,
    allProfileIds: nonMachineProfileIds(store),
    resolveProvider: (id) => store?.profiles?.[id]?.provider,
  });
  return {
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: DEFAULT_ACCOUNT_POOL_NAME,
    isDefault: true,
    accountOrder,
    strategy: { kind: "inherit" },
  };
}

function ensureDefaultPoolSeeded(store: AuthProfileStore | null): AccountPool {
  const existing = readAccountPool(DEFAULT_ACCOUNT_POOL_ID);
  if (existing) {
    return existing;
  }
  const seeded = seedDefaultAccountPoolFromLegacy({
    accountOrderByProvider: store?.order,
    allProfileIds: nonMachineProfileIds(store),
    resolveProvider: (id) => store?.profiles?.[id]?.provider,
  });
  return seeded.pool ?? synthesizeDefaultPool(store);
}

/** Generate the next default pool name (`"Pool #2"`, `"Pool #3"`, ...) avoiding collisions. */
export function nextAutoPoolName(existing: readonly Pick<AccountPool, "name">[]): string {
  const taken = new Set(existing.map((pool) => pool.name.trim().toLowerCase()));
  let num = Math.max(2, existing.length + 1);
  while (taken.has(`pool #${num}`)) {
    num += 1;
  }
  return `Pool #${num}`;
}

/** Generate a unique valid slug ID for a newly created pool. */
export function generateUniquePoolId(name: string, existingIds: ReadonlySet<string>): string {
  const baseRaw = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96);
  const base = !baseRaw || baseRaw === DEFAULT_ACCOUNT_POOL_ID ? "pool" : baseRaw;
  if (!existingIds.has(base) && base !== DEFAULT_ACCOUNT_POOL_ID) {
    return base;
  }
  let suffix = 2;
  while (existingIds.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

function poolExists(poolId: string): boolean {
  if (poolId === DEFAULT_ACCOUNT_POOL_ID) {
    return true;
  }
  return Boolean(readAccountPool(poolId));
}

const listPools: GatewayRequestHandler = ({ respond }) => {
  try {
    const store = safeReadAuthStore();
    const now = Date.now();
    const stored = listAccountPools();
    const hasDefault = stored.some((pool) => pool.id === DEFAULT_ACCOUNT_POOL_ID);
    const pools = hasDefault ? stored : [synthesizeDefaultPool(store), ...stored];
    const rows: PoolListRow[] = pools.map((pool) => ({
      ...pool,
      accountCount: pool.accountOrder.length,
      readyCount: countReadyAccounts(pool.accountOrder, store, now),
    }));
    respond(true, { pools: rows, defaultPoolId: DEFAULT_ACCOUNT_POOL_ID }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

const createPool: GatewayRequestHandler = ({ params, respond }) => {
  try {
    const store = safeReadAuthStore();
    ensureDefaultPoolSeeded(store);
    const existing = listAccountPools();
    const existingIds = new Set(existing.map((pool) => pool.id));

    const rawName = typeof params.name === "string" ? params.name.trim() : "";
    const name = rawName || nextAutoPoolName(existing);
    if (name.length > 120) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Pool name must be 120 characters or fewer."));
      return;
    }
    const id = generateUniquePoolId(name, existingIds);

    if (params.accountOrder !== undefined && !Array.isArray(params.accountOrder)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "accountOrder must be an array of profile IDs."),
      );
      return;
    }
    const accountOrder = Array.isArray(params.accountOrder) ? normalizeAccountPoolOrder(params.accountOrder) : [];
    const disabledKinds =
      params.disabledKinds !== undefined ? normalizeAccountPoolDisabledKinds(params.disabledKinds) : undefined;

    let strategy: AccountPoolStrategy = { kind: "inherit" };
    if (params.strategy !== undefined) {
      try {
        strategy = normalizeAccountPoolStrategy(params.strategy);
      } catch {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Invalid pool strategy."));
        return;
      }
    }

    const pool = writeAccountPool({
      id,
      name,
      isDefault: false,
      accountOrder,
      ...(disabledKinds ? { disabledKinds } : {}),
      strategy,
    });
    log.info(`evt=pool-created id=${pool.id} accounts=${pool.accountOrder.length} strategy=${pool.strategy.kind}`);
    respond(true, { pool }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

const updatePool: GatewayRequestHandler = ({ params, respond }) => {
  let id: string;
  try {
    id = normalizeAccountPoolId(params.id);
  } catch {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "pools.update requires a valid pool id."));
    return;
  }

  try {
    const store = safeReadAuthStore();
    if (id === DEFAULT_ACCOUNT_POOL_ID) {
      ensureDefaultPoolSeeded(store);
    }
    const existing = readAccountPool(id);
    if (!existing) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Account pool "${id}" does not exist.`));
      return;
    }

    let name = existing.name;
    if (params.name !== undefined) {
      const trimmed = typeof params.name === "string" ? params.name.trim() : "";
      if (!trimmed || trimmed.length > 120) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "Pool name must be a non-empty string up to 120 characters."),
        );
        return;
      }
      name = trimmed;
    }

    let accountOrder = existing.accountOrder;
    if (params.accountOrder !== undefined) {
      if (!Array.isArray(params.accountOrder)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "accountOrder must be an array of profile IDs."),
        );
        return;
      }
      accountOrder = normalizeAccountPoolOrder(params.accountOrder);
    }

    let disabledKinds = existing.disabledKinds;
    if ("disabledKinds" in params && params.disabledKinds !== undefined) {
      disabledKinds =
        params.disabledKinds === null ? undefined : normalizeAccountPoolDisabledKinds(params.disabledKinds);
    }

    let strategy = existing.strategy;
    if (params.strategy !== undefined) {
      try {
        strategy = normalizeAccountPoolStrategy(params.strategy);
      } catch {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Invalid pool strategy."));
        return;
      }
    }

    const pool = writeAccountPool({
      id: existing.id,
      name,
      isDefault: existing.isDefault,
      accountOrder,
      ...(disabledKinds ? { disabledKinds } : {}),
      strategy,
    });
    log.info(`evt=pool-updated id=${pool.id} accounts=${pool.accountOrder.length} strategy=${pool.strategy.kind}`);
    respond(true, { pool }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

const deletePool: GatewayRequestHandler = ({ params, respond }) => {
  let id: string;
  try {
    id = normalizeAccountPoolId(params.id);
  } catch {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "pools.delete requires a valid pool id."));
    return;
  }
  if (id === DEFAULT_ACCOUNT_POOL_ID) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Default Pool cannot be deleted."));
    return;
  }

  try {
    const deleted = deleteAccountPool(id);
    if (!deleted) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Account pool "${id}" does not exist.`));
      return;
    }
    // Remove dangling pool references from projects (bounded by project count).
    try {
      for (const project of listProjects()) {
        const hasAllowed = project.allowedPools?.includes(id) === true;
        const hasDefault = project.defaultPoolId === id;
        if (!hasAllowed && !hasDefault) {
          continue;
        }
        const nextAllowed = hasAllowed ? (project.allowedPools ?? []).filter((poolId) => poolId !== id) : undefined;
        updateProject(project.id, {
          ...(hasAllowed ? { allowedPools: nextAllowed && nextAllowed.length > 0 ? nextAllowed : null } : {}),
          ...(hasDefault ? { defaultPoolId: null } : {}),
        });
      }
    } catch (cleanupErr) {
      log.warn(`evt=pool-delete-project-cleanup-failed id=${id} error=${String(cleanupErr)}`);
    }
    log.info(`evt=pool-deleted id=${id}`);
    respond(true, { ok: true }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

const assignProjectPool: GatewayRequestHandler = ({ params, respond }) => {
  const projectId = typeof params.projectId === "string" ? params.projectId.trim() : "";
  if (!projectId) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "pools.assignProject requires projectId."));
    return;
  }

  try {
    const project = getProject(projectId);
    if (!project) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Project "${projectId}" does not exist.`));
      return;
    }

    let allowedPools: string[] | null | undefined;
    if ("allowedPools" in params && params.allowedPools !== undefined) {
      if (params.allowedPools === null) {
        allowedPools = null;
      } else if (!Array.isArray(params.allowedPools)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "allowedPools must be an array of pool IDs or null."),
        );
        return;
      } else {
        const normalized: string[] = [];
        for (const rawId of params.allowedPools) {
          let poolId: string;
          try {
            poolId = normalizeAccountPoolId(rawId);
          } catch {
            respond(
              false,
              undefined,
              errorShape(ErrorCodes.INVALID_REQUEST, `Invalid pool ID in allowedPools: ${String(rawId)}`),
            );
            return;
          }
          if (!poolExists(poolId)) {
            respond(
              false,
              undefined,
              errorShape(ErrorCodes.INVALID_REQUEST, `Account pool "${poolId}" does not exist.`),
            );
            return;
          }
          if (!normalized.includes(poolId)) {
            normalized.push(poolId);
          }
        }
        allowedPools = normalized.length > 0 ? normalized : null;
      }
    }

    let defaultPoolId: string | null | undefined;
    if ("defaultPoolId" in params && params.defaultPoolId !== undefined) {
      if (params.defaultPoolId === null || params.defaultPoolId === "") {
        defaultPoolId = null;
      } else {
        try {
          defaultPoolId = normalizeAccountPoolId(params.defaultPoolId);
        } catch {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Invalid defaultPoolId."));
          return;
        }
        if (!poolExists(defaultPoolId)) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, `Account pool "${defaultPoolId}" does not exist.`),
          );
          return;
        }
      }
    }

    updateProject(projectId, {
      ...(allowedPools !== undefined ? { allowedPools } : {}),
      ...(defaultPoolId !== undefined ? { defaultPoolId } : {}),
    });
    log.info(
      `evt=pool-assigned-project project=${projectId} defaultPool=${defaultPoolId ?? "-"} allowed=${Array.isArray(allowedPools) ? allowedPools.join(",") : "-"}`,
    );
    respond(true, { ok: true }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

const assignAgentPool: GatewayRequestHandler = ({ params, respond }) => {
  const agentId = typeof params.agentId === "string" ? params.agentId.trim() : "";
  if (!agentId) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "pools.assignAgent requires agentId."));
    return;
  }

  try {
    if (params.poolId === null || params.poolId === "") {
      clearAgentPool(agentId);
      log.info(`evt=pool-assigned-agent agent=${agentId} pool=cleared`);
      respond(true, { ok: true }, undefined);
      return;
    }
    let poolId: string;
    try {
      poolId = normalizeAccountPoolId(params.poolId);
    } catch {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "pools.assignAgent requires a valid poolId or null."),
      );
      return;
    }
    if (!poolExists(poolId)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Account pool "${poolId}" does not exist.`));
      return;
    }
    writeAgentPool(agentId, poolId);
    log.info(`evt=pool-assigned-agent agent=${agentId} pool=${poolId}`);
    respond(true, { ok: true }, undefined);
  } catch (err) {
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
  }
};

export const poolsHandlers: GatewayRequestHandlers = {
  "pools.list": listPools,
  "pools.create": createPool,
  "pools.update": updatePool,
  "pools.delete": deletePool,
  "pools.assignProject": assignProjectPool,
  "pools.assignAgent": assignAgentPool,
};
