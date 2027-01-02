/**
 * Apply an approved `pool-assign` permission request (canon
 * `permission-requests-pool-assign.ts`): re-checks that the requested pool
 * (and target project for `targetKind === "project"`) still exists and matches
 * the card's name, then writes the assignment as the operator's confirmed
 * choice. A pool or project that disappeared or changed identity since the card
 * was raised writes nothing (`PermissionRequestStaleError`).
 */

import type { PoolAssignNextPool, PoolAssignRequestChange } from "../../canon/permission-requests-pool-assign.js";
import { loadConfig } from "../../config/config.js";
import { mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { updateSessionStoreEntry } from "../../config/sessions/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { PermissionRequestStaleError } from "../../permission-requests/registry.js";
import { getProject } from "../../projects/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { PlacementStrategy } from "../auth-profiles/placer.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { emptyDefaultFailClosedPool } from "./active-pool.js";
import { resolveAgentUnassignFallback } from "./agent-unassign-fallback.js";
import { emitRouteEvent } from "./events.js";
import {
  type AccountLeftUnpooled,
  formatPoolAccountsUnreadableMessage,
  listAccountsLeftUnpooled,
  readAuthStoreStrict,
} from "./pool-accounts-left.js";
import { isRoutingStorePoolsLost } from "./pool-fence-seen.js";
import { clearAccountAddTargetForPool } from "./pool-membership.js";
import {
  buildDefaultPoolLegacySeedParams,
  filterOutMachineProfiles,
  finishOperatorPoolsWrite,
  formatPoolLogId,
  formatPoolLogOrder,
  safeReadAuthStoreForPools,
  synthesizeDefaultPoolFromAuthStore,
} from "./pool-operator-write.js";
import { poolBillFacts, poolBillsMoreThanAsked } from "./pool-order-billing.js";
import {
  type AccountPoolUser,
  formatPoolInUseMessage,
  formatPoolUsersUnreadableMessage,
  listAccountPoolUsers,
  POOL_CHECK_FAILED,
} from "./pool-users.js";
import {
  type AccountPool,
  AccountPoolConflictError,
  type AccountPoolExpected,
  AccountPoolMissingError,
  type AccountPoolWrite,
  clearAgentPool,
  computeAccountPoolRevision,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  deleteAccountPool,
  resolveClearedHarnessSignInRefs,
  matchesAccountPoolExpected,
  type PoolHarnessId,
  readAccountPool,
  readAccountPoolWithRevision,
  readAgentPool,
  seedDefaultAccountPoolFromLegacy,
  writeAccountPool,
  writeAgentPool,
} from "./pools-store.js";
import { assignProjectAccountPools, projectPoolIdAfter } from "./project-pool-assign.js";
import { grantPoolSpawn, POOL_SPAWN_GRANT_TTL_MS } from "./store.js";

const log = createSubsystemLogger("routing/pool-assign");

export type ApplyPoolAssignDeps = {
  readPool?: typeof readAccountPool;
  readPoolWithRevision?: typeof readAccountPoolWithRevision;
  writePool?: typeof writeAccountPool;
  deletePool?: typeof deleteAccountPool;
  writeAgentPool?: typeof writeAgentPool;
  readAgentPool?: typeof readAgentPool;
  clearAgentPool?: typeof clearAgentPool;
  writeSessionPool?: (sessionKey: string, poolId: string, coversChildren: boolean) => Promise<void>;
  grantPoolSpawn?: typeof grantPoolSpawn;
  now?: () => number;
  getProject?: (projectId: string) => {
    id: string;
    name?: string;
    defaultPoolId?: string;
    allowedPools?: readonly string[];
  } | null;
  clearAddTargetForPool?: typeof clearAccountAddTargetForPool;
  readAuthStore?: () => AuthProfileStore | null;
  assignProjectPools?: (input: {
    projectId: string;
    defaultPoolId?: string | null;
    allowedPools?: string[] | null;
  }) => { ok: true } | { ok: false; message: string };
  /** Writes the install's placement stop (`auth.placement.stopPercentLeft`); `null` clears it to the default. */
  writePlacementStop?: (stopPercentLeft: number | null) => Promise<void>;
  /** Asking chat/agent for audit logging on pool create/update/delete. */
  actor?: { sessionKey?: string; requesterId?: string };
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

/** The accounts, to judge how they bill. Throws when they can't be read: an unreadable store is not one with no accounts. */
function readAccountsForBillCheck(poolName: string, deps: ApplyPoolAssignDeps): AuthProfileStore {
  let cause: unknown;
  let why = "no account store";
  try {
    const store = deps.readAuthStore ? deps.readAuthStore() : readAuthStoreStrict();
    if (store) {
      return store;
    }
  } catch (error) {
    cause = error;
    why = String(error);
  }
  log.warn(`evt=pool-update-billing-check-failed pool=${poolName} error=${why}`);
  throw new Error(
    `Arc couldn't check how this pool's accounts bill, so ${poolName} wasn't changed. Try again in a moment.`,
    { cause },
  );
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

function resolveExistingPoolForOperatorEdit(
  poolId: string,
  readPool: typeof readAccountPool,
  opts?: { readOnly?: boolean },
): AccountPool | undefined {
  const existing = readPool(poolId);
  if (existing) {
    return existing;
  }
  if (poolId !== DEFAULT_ACCOUNT_POOL_ID) {
    return undefined;
  }
  if (isRoutingStorePoolsLost()) {
    return {
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" as const },
    };
  }
  const store = safeReadAuthStoreForPools();
  if (opts?.readOnly) {
    return synthesizeDefaultPoolFromAuthStore(store);
  }
  const seeded = seedDefaultAccountPoolFromLegacy(buildDefaultPoolLegacySeedParams(store));
  return seeded.pool ?? synthesizeDefaultPoolFromAuthStore(store);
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
  const existing = resolveExistingPoolForOperatorEdit(params.poolId, readPool, { readOnly: Boolean(deps.writePool) });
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
 * When `expectedPreviousHarnessSignInRefs` is supplied, checks the live pool before any write (including seeding
 * Default Pool) and again atomically inside `writeAccountPool`, throwing `PermissionRequestStaleError` if the
 * stored list changed since the card was raised.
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
  if (expected && !matchesAccountPoolExpected({ pool: live, revision: null }, expected).ok) {
    throw new PermissionRequestStaleError(POOL_CHANGED_STALE_MESSAGE, "pool-changed");
  }
  const existing =
    live ?? resolveExistingPoolForOperatorEdit(params.poolId, readPool, { readOnly: Boolean(deps.writePool) });
  if (!existing) {
    return { ok: false, message: `Account pool "${params.poolId}" does not exist.` };
  }
  const nextRefs =
    params.harnessSignInRefs === null
      ? resolveClearedHarnessSignInRefs({
          refs: existing.harnessSignInRefs,
          error: existing.harnessSignInRefsError,
        })
      : params.harnessSignInRefs;
  const nextPool: AccountPoolWrite = {
    ...basePoolWrite(existing),
    harnessSignInRefs: nextRefs,
  };
  let saved: AccountPool;
  if (deps.writePool) {
    saved =
      deps.writePool(nextPool) ??
      ({
        ...existing,
        ...(nextRefs !== null ? { harnessSignInRefs: nextRefs } : { harnessSignInRefs: undefined }),
        harnessSignInRefsError: undefined,
      } as AccountPool);
  } else {
    try {
      saved = writeAccountPool(nextPool, { ...(expected ? { expected } : {}), repair: true });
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
  }
  emitRouteEvent({ type: "route.table_updated" });
  return { ok: true, pool: saved };
}

/**
 * Persist a pool's `allowedHarnesses` restriction for an approved `pool-assign` card
 * (`routing set_pool_allowed_harnesses` always asks on one). `null` clears back to all compatible.
 * When `expectedPreviousAllowedHarnesses` is supplied, checks the live pool before any write (including seeding
 * Default Pool) and again atomically inside `writeAccountPool`, throwing `PermissionRequestStaleError` if the
 * stored policy changed since the card was raised.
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
  if (expected && !matchesAccountPoolExpected({ pool: live, revision: null }, expected).ok) {
    throw new PermissionRequestStaleError(POOL_CHANGED_STALE_MESSAGE, "pool-changed");
  }
  const existing =
    live ?? resolveExistingPoolForOperatorEdit(params.poolId, readPool, { readOnly: Boolean(deps.writePool) });
  if (!existing) {
    return { ok: false, message: `Account pool "${params.poolId}" does not exist.` };
  }
  const nextPool: AccountPoolWrite = {
    ...basePoolWrite(existing),
    allowedHarnesses: params.allowedHarnesses,
  };
  let saved: AccountPool;
  if (deps.writePool) {
    saved =
      deps.writePool(nextPool) ??
      ({
        ...existing,
        ...(params.allowedHarnesses ? { allowedHarnesses: params.allowedHarnesses } : { allowedHarnesses: undefined }),
        allowedHarnessesError: undefined,
      } as AccountPool);
  } else {
    try {
      saved = writeAccountPool(nextPool, { ...(expected ? { expected } : {}), repair: true });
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
  }
  emitRouteEvent({ type: "route.table_updated" });
  return { ok: true, pool: saved };
}

function ensureDefaultPoolSeededForOperatorWrite(
  store: AuthProfileStore | null,
  readPool: typeof readAccountPool,
  writePool: typeof writeAccountPool,
  readOnly: boolean,
): AccountPool {
  const existing = readPool(DEFAULT_ACCOUNT_POOL_ID);
  if (existing) {
    return existing;
  }
  if (isRoutingStorePoolsLost()) {
    const empty = emptyDefaultFailClosedPool();
    return readOnly ? empty : writePool(empty);
  }
  if (readOnly) {
    return synthesizeDefaultPoolFromAuthStore(store);
  }
  const seeded = seedDefaultAccountPoolFromLegacy(buildDefaultPoolLegacySeedParams(store));
  return seeded.pool ?? synthesizeDefaultPoolFromAuthStore(store);
}

/**
 * Whether the card named every next pool there is now, with the same name and payer, for every project it is for. A
 * project the agent no longer works in (its last chat there ended) takes nothing back.
 */
function cardNamedNextPools(asked: readonly PoolAssignNextPool[], live: readonly PoolAssignNextPool[]): boolean {
  return live.every((next) => {
    const named = asked.find(
      (entry) =>
        entry.poolId === next.poolId &&
        entry.poolName === next.poolName &&
        entry.payerSummary === next.payerSummary &&
        entry.chats === next.chats,
    );
    return named !== undefined && next.projects.every((project) => named.projects.includes(project));
  });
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

  // Unassigning an agent's pool succeeds even if the previously assigned pool was already deleted,
  // but fails stale if the agent's live pool binding OR its fallback pool changed since the card was raised.
  if (change.targetKind === "agent-unassign") {
    const liveAgentPool = (deps.readAgentPool ?? readAgentPool)(change.targetId);
    if (liveAgentPool !== change.previousPoolId) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: agent ${change.agentName ?? change.targetId}'s account pool changed since this was asked. Ask again.`,
        "pool-changed",
      );
    }
    const liveFallback = resolveAgentUnassignFallback(change.targetId);
    if (!liveFallback.ok) {
      if (liveFallback.code !== POOL_CHECK_FAILED) {
        throw new PermissionRequestStaleError(liveFallback.message, "pool-changed");
      }
      // Couldn't be read: the card stays open, so the operator can answer again.
      throw new Error(liveFallback.message);
    }
    if (!cardNamedNextPools(change.nextPools ?? [], liveFallback.nextPools)) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: what ${liveFallback.agentName} would pay from next changed since this was asked. Ask again.`,
        "pool-changed",
      );
    }
    (deps.clearAgentPool ?? clearAgentPool)(change.targetId);
    if (!deps.clearAgentPool) {
      finishOperatorPoolsWrite();
    }
    emitRouteEvent({ type: "route.table_updated" });
    log.info(
      `evt=pool-assign-approved targetKind=agent-unassign target=${change.targetId} nextPools=${liveFallback.nextPools.map((next) => next.poolId ?? "harness").join(",")}`,
    );
    return;
  }

  const readPool = deps.readPool ?? readAccountPool;
  const chat = formatPoolLogId(deps.actor?.sessionKey);
  const agent = formatPoolLogId(deps.actor?.requesterId);
  const actorLog = chat ? `by=agent-chat chat=${chat}` : agent ? `by=agent:${agent}` : "by=card";

  // Creating a new pool requires that the pool id does not exist yet (not that it already exists).
  if (change.targetKind === "pool-create") {
    if (change.poolId === DEFAULT_ACCOUNT_POOL_ID) {
      throw new PermissionRequestStaleError(
        "Nothing was changed: Default Pool already exists and cannot be created.",
        "pool-changed",
      );
    }
    if (readPool(change.poolId)) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: account pool ${change.poolName} (${change.poolId}) already exists. Ask again.`,
        "pool-changed",
      );
    }
    const store = deps.readAuthStore ? deps.readAuthStore() : safeReadAuthStoreForPools();
    const writePool = deps.writePool ?? writeAccountPool;
    if (!deps.writePool) {
      ensureDefaultPoolSeededForOperatorWrite(store, readPool, writePool, false);
    }
    const accountOrder = filterOutMachineProfiles(change.accountOrder ?? [], store);
    writePool({
      id: change.poolId,
      name: change.poolName,
      isDefault: false,
      accountOrder,
      ...(change.disabledKinds ? { disabledKinds: change.disabledKinds } : {}),
      strategy: change.strategy ?? { kind: "inherit" },
      ...(change.placement ? { placement: change.placement } : {}),
      ...(change.harnessSignInRefs ? { harnessSignInRefs: change.harnessSignInRefs } : {}),
      ...(change.allowedHarnesses ? { allowedHarnesses: change.allowedHarnesses } : {}),
    });
    if (!deps.writePool) {
      finishOperatorPoolsWrite(store);
    }
    emitRouteEvent({ type: "route.table_updated" });
    log.info(
      `evt=pool-assign-approved targetKind=pool-create pool=${change.poolId} accounts=${accountOrder.length} order=${formatPoolLogOrder(accountOrder)} ${actorLog}`,
    );
    return;
  }

  assertLivePoolMatches(change.poolId, change.poolName, readPool);

  if (change.targetKind === "pool-update") {
    const store = deps.readAuthStore ? deps.readAuthStore() : safeReadAuthStoreForPools();
    const readWithRevision = deps.readPoolWithRevision ?? readAccountPoolWithRevision;
    const writePool = deps.writePool ?? writeAccountPool;
    const hasExpectedRevision = change.expectedRevision !== undefined;

    if (change.poolId === DEFAULT_ACCOUNT_POOL_ID && !readPool(DEFAULT_ACCOUNT_POOL_ID)) {
      const defaultFallback = isRoutingStorePoolsLost()
        ? emptyDefaultFailClosedPool()
        : synthesizeDefaultPoolFromAuthStore(store);
      if (hasExpectedRevision) {
        const fallbackRevision = computeAccountPoolRevision(defaultFallback);
        const check = matchesAccountPoolExpected(
          { pool: defaultFallback, revision: fallbackRevision },
          { kind: "revision", revision: change.expectedRevision ?? null },
        );
        if (!check.ok) {
          throw new PermissionRequestStaleError(POOL_CHANGED_STALE_MESSAGE, "pool-changed");
        }
      }
      if (!deps.writePool) {
        ensureDefaultPoolSeededForOperatorWrite(store, readPool, writePool, false);
      }
    }

    const existingEntry = deps.readPool && !deps.readPoolWithRevision ? undefined : readWithRevision(change.poolId);
    const existing = existingEntry?.pool ?? readPool(change.poolId);
    if (!existing) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: account pool ${change.poolName} (${change.poolId}) no longer exists.`,
        "pool-missing",
      );
    }
    const currentRevision = existingEntry ? existingEntry.revision : computeAccountPoolRevision(existing);
    if (hasExpectedRevision) {
      const check = matchesAccountPoolExpected(
        { pool: existing, revision: currentRevision },
        { kind: "revision", revision: change.expectedRevision ?? null },
      );
      if (!check.ok) {
        throw new PermissionRequestStaleError(POOL_CHANGED_STALE_MESSAGE, "pool-changed");
      }
    }

    const nextAccountOrder =
      change.accountOrder !== undefined
        ? filterOutMachineProfiles(change.accountOrder, store)
        : filterOutMachineProfiles(existing.accountOrder, store);
    if (change.accountOrder !== undefined) {
      let orphans: AccountLeftUnpooled[];
      try {
        orphans = listAccountsLeftUnpooled(new Map([[existing.id, nextAccountOrder]]));
      } catch (error) {
        log.warn(`evt=pool-update-accounts-check-failed pool=${existing.id} error=${String(error)}`);
        throw new Error(formatPoolAccountsUnreadableMessage(existing.name, error), { cause: error });
      }
      if (orphans.length > 0) {
        throw new PermissionRequestStaleError(
          `Nothing was changed: ${orphans.map((o) => o.id).join(", ")} would be in no pool. Removing an account from its last pool disconnects it.`,
          "pool-changed",
        );
      }
      // The card said what the change means for the bill: when it means more now, the operator is asked again.
      const accounts = readAccountsForBillCheck(existing.name, deps);
      if (poolBillsMoreThanAsked(poolBillFacts(accounts, existing.accountOrder, nextAccountOrder), change)) {
        throw new PermissionRequestStaleError(
          "Nothing was changed: how an account in this pool bills changed since it was asked, ask again.",
          "pool-changed",
        );
      }
    }

    const nextDisabledKinds =
      change.disabledKinds === undefined
        ? existing.disabledKinds
        : change.disabledKinds === null
          ? undefined
          : change.disabledKinds;
    const nextPlacement =
      change.placement === undefined ? existing.placement : change.placement === null ? undefined : change.placement;
    const nextPool: AccountPoolWrite = {
      id: existing.id,
      name: change.nextPoolName ?? existing.name,
      isDefault: existing.isDefault,
      accountOrder: nextAccountOrder,
      ...(nextDisabledKinds ? { disabledKinds: nextDisabledKinds } : {}),
      strategy: change.strategy ?? existing.strategy,
      ...(nextPlacement ? { placement: nextPlacement } : {}),
    };

    if (deps.writePool) {
      deps.writePool(nextPool);
    } else {
      try {
        writeAccountPool(nextPool, {
          ...(hasExpectedRevision ? { expected: { kind: "revision", revision: change.expectedRevision ?? null } } : {}),
          repair: true,
        });
      } catch (err) {
        if (err instanceof AccountPoolConflictError) {
          throw new PermissionRequestStaleError(POOL_CHANGED_STALE_MESSAGE, "pool-changed");
        }
        if (err instanceof AccountPoolMissingError) {
          throw new PermissionRequestStaleError(
            `Nothing was changed: account pool ${change.poolName} (${change.poolId}) no longer exists.`,
            "pool-missing",
          );
        }
        throw err;
      }
      finishOperatorPoolsWrite(store);
    }
    emitRouteEvent({ type: "route.table_updated" });
    log.info(
      `evt=pool-assign-approved targetKind=pool-update pool=${change.poolId} before=${formatPoolLogOrder(existing.accountOrder)} after=${formatPoolLogOrder(nextAccountOrder)} ${actorLog}`,
    );
    return;
  }

  if (change.targetKind === "pool-delete") {
    if (change.poolId === DEFAULT_ACCOUNT_POOL_ID) {
      throw new PermissionRequestStaleError("Nothing was changed: Default Pool cannot be deleted.", "pool-changed");
    }
    // Everything that uses the pool is read again, by the reader `pools.delete` and the ask use. Nothing between this
    // read and the delete awaits, and a delete never moves anything.
    let users: AccountPoolUser[];
    try {
      users = listAccountPoolUsers(change.poolId);
    } catch (error) {
      log.warn(`evt=pool-delete-users-check-failed id=${change.poolId} error=${String(error)}`);
      throw new Error(formatPoolUsersUnreadableMessage(change.poolName, error), { cause: error });
    }
    if (users.length > 0) {
      throw new PermissionRequestStaleError(formatPoolInUseMessage(change.poolName, users), "pool-changed");
    }
    // The card named the pool's accounts and harness sign-ins: one that joined or left since is a change the operator
    // hasn't seen.
    const pool = readPool(change.poolId);
    const named = new Set(change.accountOrder ?? []);
    const current = new Set(pool?.accountOrder ?? []);
    const sameAccounts = named.size === current.size && [...current].every((id) => named.has(id));
    const sameSignIns = matchesAccountPoolExpected(
      { pool, revision: null },
      {
        kind: "harness-sign-ins",
        harnessSignInRefs: change.previousHarnessSignInRefs ?? null,
        invalid: Boolean(change.previousHarnessSignInRefsInvalid),
      },
    ).ok;
    if (!sameAccounts || !sameSignIns) {
      throw new PermissionRequestStaleError(POOL_CHANGED_STALE_MESSAGE, "pool-changed");
    }
    const store = deps.readAuthStore ? deps.readAuthStore() : safeReadAuthStoreForPools();
    (deps.clearAddTargetForPool ?? clearAccountAddTargetForPool)(change.poolId);
    const deleted = (deps.deletePool ?? deleteAccountPool)(change.poolId);
    if (!deleted) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: account pool ${change.poolName} (${change.poolId}) no longer exists.`,
        "pool-missing",
      );
    }
    if (!deps.deletePool) {
      finishOperatorPoolsWrite(store);
    }
    emitRouteEvent({ type: "route.table_updated" });
    log.info(`evt=pool-assign-approved targetKind=pool-delete pool=${change.poolId} ${actorLog}`);
    return;
  }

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
    if (projectPoolIdAfter(project, change) !== change.poolId) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: project ${project.name ?? project.id}'s chats would use another pool than ${change.poolName}. Ask again.`,
        "project-pool-invalid",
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
    // As `pools.assignProject` and `pools.assignAgent` do: open chats read their pool again on it.
    emitRouteEvent({ type: "route.table_updated" });
    log.info(
      `evt=pool-assign-approved targetKind=project target=${change.targetId} defaultPool=${change.defaultPoolId ?? "-"} allowed=${Array.isArray(change.allowedPools) ? change.allowedPools.join(",") : "-"}`,
    );
    return;
  }

  if (change.targetKind === "agent") {
    (deps.writeAgentPool ?? writeAgentPool)(change.targetId, change.poolId);
    emitRouteEvent({ type: "route.table_updated" });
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
  emitRouteEvent({ type: "route.table_updated" });
  log.info(
    `evt=pool-assign-approved targetKind=session target=${change.targetId} pool=${change.poolId} coversChildren=${change.coversChildren}`,
  );
}
