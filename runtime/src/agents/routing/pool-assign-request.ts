/**
 * Apply an approved `pool-assign` permission request (canon
 * `permission-requests-pool-assign.ts`): re-checks that the requested pool
 * (and target project for `targetKind === "project"`) still exists and matches
 * the card's name, then writes the assignment as the operator's confirmed
 * choice. A pool or project that disappeared or changed identity since the card
 * was raised writes nothing (`PermissionRequestStaleError`).
 */

import type { PoolAssignRequestChange } from "../../canon/permission-requests-pool-assign.js";
import { loadConfig } from "../../config/config.js";
import { mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { updateSessionStoreEntry } from "../../config/sessions/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { PermissionRequestStaleError } from "../../permission-requests/registry.js";
import { getProject } from "../../projects/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { PlacementStrategy } from "../auth-profiles/placer.js";
import { emitRouteEvent } from "./events.js";
import { isRoutingStorePoolsLost } from "./pool-fence-seen.js";
import { finishOperatorPoolsWrite } from "./pool-operator-write.js";
import {
  type AccountPool,
  AccountPoolConflictError,
  type AccountPoolExpected,
  AccountPoolMissingError,
  type AccountPoolWrite,
  buildDefaultPoolAccountOrder,
  computeAccountPoolRevision,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  matchesAccountPoolExpected,
  type PoolHarnessId,
  readAccountPool,
  seedDefaultAccountPoolFromLegacy,
  writeAccountPool,
  writeAgentPool,
} from "./pools-store.js";
import { assignProjectAccountPools } from "./project-pool-assign.js";
import { grantPoolSpawn, POOL_SPAWN_GRANT_TTL_MS, readRoutingTable } from "./store.js";

const log = createSubsystemLogger("routing/pool-assign");

export type ApplyPoolAssignDeps = {
  readPool?: typeof readAccountPool;
  writePool?: typeof writeAccountPool;
  writeAgentPool?: typeof writeAgentPool;
  writeSessionPool?: (sessionKey: string, poolId: string, coversChildren: boolean) => Promise<void>;
  grantPoolSpawn?: typeof grantPoolSpawn;
  now?: () => number;
  getProject?: (projectId: string) => { id: string; name?: string } | null;
  assignProjectPools?: (input: {
    projectId: string;
    defaultPoolId?: string | null;
    allowedPools?: string[] | null;
  }) => { ok: true } | { ok: false; message: string };
  /** Writes the install's placement stop (`auth.placement.stopPercentLeft`); `null` clears it to the default. */
  writePlacementStop?: (stopPercentLeft: number | null) => Promise<void>;
};

/**
 * Write the install's placement stop through the central config writer (`mutateConfigFile`: locked, atomic, with the
 * live snapshot refreshed), as the operator's own write: used only by an approved `placement-stop` card (the
 * `routing` tool's `set_placement_stop` always asks). `null` removes the key, so the default applies.
 */
export async function applyPlacementStopChange(stopPercentLeft: number | null): Promise<void> {
  await mutateConfigFile(
    (config) => {
      const auth = config.auth !== null && typeof config.auth === "object" ? config.auth : {};
      const placement = auth.placement !== null && typeof auth.placement === "object" ? auth.placement : {};
      if ((placement.stopPercentLeft ?? null) === stopPercentLeft) {
        return SKIP_WRITE;
      }
      const nextPlacement = { ...placement };
      if (stopPercentLeft === null) {
        delete nextPlacement.stopPercentLeft;
      } else {
        nextPlacement.stopPercentLeft = stopPercentLeft;
      }
      config.auth = { ...auth, placement: nextPlacement };
      return true;
    },
    { label: "placement-stop" },
  );
}

async function defaultWriteSessionPool(sessionKey: string, poolId: string, coversChildren: boolean): Promise<void> {
  const cfg = loadConfig();
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  const storePath = resolveStorePath(cfg.session?.store, { agentId });
  await updateSessionStoreEntry({
    storePath,
    sessionKey,
    update: async (existing) => ({
      ...existing,
      poolId,
      poolAssignedBy: "operator",
      poolCoversChildren: coversChildren,
      updatedAt: Date.now(),
    }),
  });
}

const POOL_CHANGED_STALE_MESSAGE = "Nothing was changed: this pool changed since it was asked, ask again.";

function buildUnwrittenDefaultPoolForOperatorEdit(): AccountPool {
  if (isRoutingStorePoolsLost()) {
    return {
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
    };
  }
  let providerOrder: string[] = [];
  try {
    providerOrder = readRoutingTable().providerOrder ?? [];
  } catch {
    providerOrder = [];
  }
  return {
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: DEFAULT_ACCOUNT_POOL_NAME,
    isDefault: true,
    accountOrder: buildDefaultPoolAccountOrder({ providerOrder }),
    strategy: { kind: "inherit" },
  };
}

function assertLivePoolMatches(
  poolId: string,
  expectedName: string | undefined,
  readPool: typeof readAccountPool,
): void {
  const livePool = readPool(poolId);
  if (!livePool) {
    if (poolId === DEFAULT_ACCOUNT_POOL_ID) {
      return;
    }
    const label = expectedName ? `${expectedName} (${poolId})` : poolId;
    throw new PermissionRequestStaleError(
      `Nothing was changed: account pool ${label} no longer exists.`,
      "pool-missing",
    );
  }
  if (expectedName && livePool.name.trim() !== expectedName.trim()) {
    throw new PermissionRequestStaleError(
      `Nothing was changed: account pool ${poolId} was renamed to ${livePool.name} since this was asked. Ask again.`,
      "pool-renamed",
    );
  }
}

function resolveExistingPoolForOperatorEdit(poolId: string, readPool: typeof readAccountPool): AccountPool | undefined {
  return (
    readPool(poolId) ??
    (poolId === DEFAULT_ACCOUNT_POOL_ID
      ? isRoutingStorePoolsLost()
        ? {
            id: DEFAULT_ACCOUNT_POOL_ID,
            name: DEFAULT_ACCOUNT_POOL_NAME,
            isDefault: true,
            accountOrder: [],
            strategy: { kind: "inherit" as const },
          }
        : (seedDefaultAccountPoolFromLegacy().pool ?? {
            id: DEFAULT_ACCOUNT_POOL_ID,
            name: DEFAULT_ACCOUNT_POOL_NAME,
            isDefault: true,
            accountOrder: [],
            strategy: { kind: "inherit" as const },
          })
      : undefined)
  );
}

function basePoolWrite(existing: AccountPool): AccountPoolWrite {
  return {
    id: existing.id,
    name: existing.name,
    isDefault: existing.isDefault,
    accountOrder: existing.accountOrder,
    ...(existing.disabledKinds ? { disabledKinds: existing.disabledKinds } : {}),
    strategy: existing.strategy,
    ...(existing.placement ? { placement: existing.placement } : {}),
  };
}

/**
 * Persist a pool placement change in-process, for an approved `pool-assign`
 * card (`routing set_pool_placement` always asks on one). Preserves the lost-`routing.db` invariant
 * by finishing through `finishOperatorPoolsWrite()` and never seeding legacy
 * accounts into Default while `isRoutingStorePoolsLost()` is active.
 */
export function applyPoolPlacementChange(
  params: { poolId: string; placement: PlacementStrategy | null },
  deps: Pick<ApplyPoolAssignDeps, "readPool" | "writePool"> = {},
): { ok: true; pool: AccountPool } | { ok: false; message: string } {
  const readPool = deps.readPool ?? readAccountPool;
  const existing = resolveExistingPoolForOperatorEdit(params.poolId, readPool);
  if (!existing) {
    return { ok: false, message: `Account pool "${params.poolId}" does not exist.` };
  }
  const writePool = deps.writePool ?? writeAccountPool;
  const nextPool: AccountPoolWrite = {
    ...basePoolWrite(existing),
    ...(params.placement ? { placement: params.placement } : { placement: undefined }),
  };
  const saved = writePool(nextPool) ?? {
    ...existing,
    ...(params.placement ? { placement: params.placement } : { placement: undefined }),
  };
  if (!deps.writePool) {
    finishOperatorPoolsWrite();
  }
  emitRouteEvent({ type: "route.table_updated" });
  return { ok: true, pool: saved };
}

/**
 * Persist a pool's harness sign-in references for an approved `pool-assign` card
 * (`routing set_pool_harness_sign_ins` always asks on one). Removing references never disconnects any computer.
 * When `expectedPreviousHarnessSignInRefs` is supplied, checks the live pool atomically with the write (before any
 * Default Pool insert) via `pools-store.ts` and throws `PermissionRequestStaleError` if the stored list changed
 * since the card was raised.
 */
export function applyPoolHarnessSignInsChange(
  params: {
    poolId: string;
    harnessSignInRefs: string[] | null;
    expectedPreviousHarnessSignInRefs?: string[] | null;
    expectedPreviousHarnessSignInRefsInvalid?: boolean;
  },
  deps: Pick<ApplyPoolAssignDeps, "readPool" | "writePool"> = {},
): { ok: true; pool: AccountPool } | { ok: false; message: string } {
  const readPool = deps.readPool ?? readAccountPool;
  const live = readPool(params.poolId);
  if (!live && params.poolId !== DEFAULT_ACCOUNT_POOL_ID) {
    return { ok: false, message: `Account pool "${params.poolId}" does not exist.` };
  }
  const hasExpected =
    params.expectedPreviousHarnessSignInRefs !== undefined ||
    params.expectedPreviousHarnessSignInRefsInvalid !== undefined;
  const expected: AccountPoolExpected | undefined = hasExpected
    ? {
        kind: "harness-sign-ins",
        harnessSignInRefs: params.expectedPreviousHarnessSignInRefs ?? null,
        invalid: Boolean(params.expectedPreviousHarnessSignInRefsInvalid),
      }
    : undefined;
  const nextRefs = params.harnessSignInRefs && params.harnessSignInRefs.length > 0 ? params.harnessSignInRefs : null;

  if (!deps.readPool && !deps.writePool) {
    const unwrittenDefaultFallback =
      params.poolId === DEFAULT_ACCOUNT_POOL_ID ? buildUnwrittenDefaultPoolForOperatorEdit() : undefined;
    const existing = live ?? unwrittenDefaultFallback;
    if (!existing) {
      return { ok: false, message: `Account pool "${params.poolId}" does not exist.` };
    }
    const nextPool: AccountPoolWrite = {
      ...basePoolWrite(existing),
      harnessSignInRefs: nextRefs,
    };
    let saved: AccountPool;
    try {
      saved = writeAccountPool(nextPool, {
        ...(expected ? { expected } : {}),
        ...(unwrittenDefaultFallback ? { unwrittenFallbackPool: unwrittenDefaultFallback } : {}),
      });
    } catch (err) {
      if (err instanceof AccountPoolConflictError) {
        throw new PermissionRequestStaleError(POOL_CHANGED_STALE_MESSAGE, "pool-changed");
      }
      if (err instanceof AccountPoolMissingError) {
        return { ok: false, message: `Account pool "${params.poolId}" does not exist.` };
      }
      throw err;
    }
    finishOperatorPoolsWrite();
    emitRouteEvent({ type: "route.table_updated" });
    return { ok: true, pool: saved };
  }

  if (expected) {
    const check = matchesAccountPoolExpected(
      { pool: live, revision: live ? computeAccountPoolRevision(live) : null },
      expected,
    );
    if (!check.ok) {
      throw new PermissionRequestStaleError(POOL_CHANGED_STALE_MESSAGE, "pool-changed");
    }
  }
  const existing = live ?? resolveExistingPoolForOperatorEdit(params.poolId, readPool);
  if (!existing) {
    return { ok: false, message: `Account pool "${params.poolId}" does not exist.` };
  }
  const writePool = deps.writePool ?? writeAccountPool;
  const nextPool: AccountPoolWrite = {
    ...basePoolWrite(existing),
    harnessSignInRefs: nextRefs,
  };
  const saved =
    writePool(nextPool) ??
    ({
      ...existing,
      ...(nextRefs ? { harnessSignInRefs: nextRefs } : { harnessSignInRefs: undefined }),
      harnessSignInRefsError: undefined,
    } as AccountPool);
  if (!deps.writePool) {
    finishOperatorPoolsWrite();
  }
  emitRouteEvent({ type: "route.table_updated" });
  return { ok: true, pool: saved };
}

/**
 * Persist a pool's `allowedHarnesses` restriction for an approved `pool-assign` card
 * (`routing set_pool_allowed_harnesses` always asks on one). `null` clears back to all compatible.
 * When `expectedPreviousAllowedHarnesses` is supplied, checks the live pool atomically with the write (before any
 * Default Pool insert) via `pools-store.ts` and throws `PermissionRequestStaleError` if the stored policy changed
 * since the card was raised.
 */
export function applyPoolAllowedHarnessesChange(
  params: {
    poolId: string;
    allowedHarnesses: PoolHarnessId[] | null;
    expectedPreviousAllowedHarnesses?: PoolHarnessId[] | null;
    expectedPreviousAllowedHarnessesInvalid?: boolean;
  },
  deps: Pick<ApplyPoolAssignDeps, "readPool" | "writePool"> = {},
): { ok: true; pool: AccountPool } | { ok: false; message: string } {
  const readPool = deps.readPool ?? readAccountPool;
  const live = readPool(params.poolId);
  if (!live && params.poolId !== DEFAULT_ACCOUNT_POOL_ID) {
    return { ok: false, message: `Account pool "${params.poolId}" does not exist.` };
  }
  const hasExpected =
    params.expectedPreviousAllowedHarnesses !== undefined ||
    params.expectedPreviousAllowedHarnessesInvalid !== undefined;
  const expected: AccountPoolExpected | undefined = hasExpected
    ? {
        kind: "allowed-harnesses",
        allowedHarnesses: params.expectedPreviousAllowedHarnesses ?? null,
        invalid: Boolean(params.expectedPreviousAllowedHarnessesInvalid),
      }
    : undefined;

  if (!deps.readPool && !deps.writePool) {
    const unwrittenDefaultFallback =
      params.poolId === DEFAULT_ACCOUNT_POOL_ID ? buildUnwrittenDefaultPoolForOperatorEdit() : undefined;
    const existing = live ?? unwrittenDefaultFallback;
    if (!existing) {
      return { ok: false, message: `Account pool "${params.poolId}" does not exist.` };
    }
    const nextPool: AccountPoolWrite = {
      ...basePoolWrite(existing),
      allowedHarnesses: params.allowedHarnesses,
    };
    let saved: AccountPool;
    try {
      saved = writeAccountPool(nextPool, {
        ...(expected ? { expected } : {}),
        ...(unwrittenDefaultFallback ? { unwrittenFallbackPool: unwrittenDefaultFallback } : {}),
      });
    } catch (err) {
      if (err instanceof AccountPoolConflictError) {
        throw new PermissionRequestStaleError(POOL_CHANGED_STALE_MESSAGE, "pool-changed");
      }
      if (err instanceof AccountPoolMissingError) {
        return { ok: false, message: `Account pool "${params.poolId}" does not exist.` };
      }
      throw err;
    }
    finishOperatorPoolsWrite();
    emitRouteEvent({ type: "route.table_updated" });
    return { ok: true, pool: saved };
  }

  if (expected) {
    const check = matchesAccountPoolExpected(
      { pool: live, revision: live ? computeAccountPoolRevision(live) : null },
      expected,
    );
    if (!check.ok) {
      throw new PermissionRequestStaleError(POOL_CHANGED_STALE_MESSAGE, "pool-changed");
    }
  }
  const existing = live ?? resolveExistingPoolForOperatorEdit(params.poolId, readPool);
  if (!existing) {
    return { ok: false, message: `Account pool "${params.poolId}" does not exist.` };
  }
  const writePool = deps.writePool ?? writeAccountPool;
  const nextPool: AccountPoolWrite = {
    ...basePoolWrite(existing),
    allowedHarnesses: params.allowedHarnesses,
  };
  const saved =
    writePool(nextPool) ??
    ({
      ...existing,
      ...(params.allowedHarnesses ? { allowedHarnesses: params.allowedHarnesses } : { allowedHarnesses: undefined }),
      allowedHarnessesError: undefined,
    } as AccountPool);
  if (!deps.writePool) {
    finishOperatorPoolsWrite();
  }
  emitRouteEvent({ type: "route.table_updated" });
  return { ok: true, pool: saved };
}

export async function applyPoolAssignRequest(
  change: PoolAssignRequestChange,
  deps: ApplyPoolAssignDeps = {},
): Promise<void> {
  // The install's placement stop names no real pool: nothing to check against the pools store.
  if (change.targetKind === "placement-stop") {
    const stopPercentLeft = change.stopPercentLeft ?? null;
    await (deps.writePlacementStop ?? applyPlacementStopChange)(stopPercentLeft);
    log.info(`evt=pool-assign-approved targetKind=placement-stop stopPercentLeft=${stopPercentLeft ?? "default"}`);
    return;
  }

  const readPool = deps.readPool ?? readAccountPool;
  assertLivePoolMatches(change.poolId, change.poolName, readPool);

  if (change.targetKind === "placement") {
    const applied = applyPoolPlacementChange(
      { poolId: change.poolId, placement: change.placement ?? null },
      { readPool: deps.readPool, writePool: deps.writePool },
    );
    if (!applied.ok) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: account pool ${change.poolName} (${change.poolId}) no longer exists.`,
        "pool-missing",
      );
    }
    log.info(
      `evt=pool-assign-approved targetKind=placement pool=${change.poolId} placement=${change.placement ?? "inherit"}`,
    );
    return;
  }

  if (change.targetKind === "harness-sign-ins") {
    const applied = applyPoolHarnessSignInsChange(
      {
        poolId: change.poolId,
        harnessSignInRefs: change.harnessSignInRefs ?? null,
        expectedPreviousHarnessSignInRefs: change.previousHarnessSignInRefs ?? null,
        expectedPreviousHarnessSignInRefsInvalid: Boolean(change.previousHarnessSignInRefsInvalid),
      },
      { readPool: deps.readPool, writePool: deps.writePool },
    );
    if (!applied.ok) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: account pool ${change.poolName} (${change.poolId}) no longer exists.`,
        "pool-missing",
      );
    }
    log.info(
      `evt=pool-assign-approved targetKind=harness-sign-ins pool=${change.poolId} count=${change.harnessSignInRefs?.length ?? 0}`,
    );
    return;
  }

  if (change.targetKind === "allowed-harnesses") {
    const applied = applyPoolAllowedHarnessesChange(
      {
        poolId: change.poolId,
        allowedHarnesses: change.allowedHarnesses ?? null,
        expectedPreviousAllowedHarnesses: change.previousAllowedHarnesses ?? null,
        expectedPreviousAllowedHarnessesInvalid: Boolean(change.previousAllowedHarnessesInvalid),
      },
      { readPool: deps.readPool, writePool: deps.writePool },
    );
    if (!applied.ok) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: account pool ${change.poolName} (${change.poolId}) no longer exists.`,
        "pool-missing",
      );
    }
    log.info(
      `evt=pool-assign-approved targetKind=allowed-harnesses pool=${change.poolId} harnesses=${change.allowedHarnesses ? change.allowedHarnesses.join(",") : "all"}`,
    );
    return;
  }

  if (change.targetKind === "project") {
    const readProject = deps.getProject ?? getProject;
    const project = readProject(change.targetId);
    if (!project) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: project ${change.projectName ?? change.targetId} no longer exists.`,
        "project-missing",
      );
    }
    if (Array.isArray(change.allowedPools)) {
      for (const allowedId of change.allowedPools) {
        assertLivePoolMatches(allowedId, change.allowedPoolNames?.[allowedId], readPool);
      }
    }
    const writeProjectPools =
      deps.assignProjectPools ??
      ((input) =>
        assignProjectAccountPools(input, {
          readAccountPool: readPool,
        }));
    const result = writeProjectPools({
      projectId: change.targetId,
      ...(change.defaultPoolId !== undefined ? { defaultPoolId: change.defaultPoolId } : {}),
      ...(change.allowedPools !== undefined ? { allowedPools: change.allowedPools } : {}),
    });
    if (!result.ok) {
      throw new PermissionRequestStaleError(`Nothing was changed: ${result.message}`, "project-pool-invalid");
    }
    log.info(
      `evt=pool-assign-approved targetKind=project target=${change.targetId} defaultPool=${change.defaultPoolId ?? "-"} allowed=${Array.isArray(change.allowedPools) ? change.allowedPools.join(",") : "-"}`,
    );
    return;
  }

  if (change.targetKind === "agent") {
    (deps.writeAgentPool ?? writeAgentPool)(change.targetId, change.poolId);
    log.info(`evt=pool-assign-approved targetKind=agent target=${change.targetId} pool=${change.poolId}`);
    return;
  }

  if (change.targetKind === "spawn") {
    const expiresAt = (deps.now ?? Date.now)() + POOL_SPAWN_GRANT_TTL_MS;
    (deps.grantPoolSpawn ?? grantPoolSpawn)({
      parentSessionKey: change.targetId,
      poolId: change.poolId,
      ...(change.projectId ? { projectId: change.projectId } : {}),
      coversChildren: change.coversChildren,
      expiresAt,
    });
    log.info(
      `evt=pool-assign-approved targetKind=spawn target=${change.targetId} pool=${change.poolId} project=${change.projectId ?? "default"} coversChildren=${change.coversChildren}`,
    );
    return;
  }

  await (deps.writeSessionPool ?? defaultWriteSessionPool)(change.targetId, change.poolId, change.coversChildren);
  log.info(
    `evt=pool-assign-approved targetKind=session target=${change.targetId} pool=${change.poolId} coversChildren=${change.coversChildren}`,
  );
}
