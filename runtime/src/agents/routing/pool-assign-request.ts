/**
 * Apply an approved `pool-assign` permission request (canon
 * `permission-requests-pool-assign.ts`): re-checks that the requested pool
 * still exists and matches the card's name, then writes the assignment as the
 * operator's confirmed choice. A pool that disappeared or changed identity
 * since the card was raised writes nothing (`PermissionRequestStaleError`).
 */

import type { PoolAssignRequestChange } from "../../canon/permission-requests-pool-assign.js";
import { loadConfig } from "../../config/config.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { updateSessionStoreEntry } from "../../config/sessions/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { PermissionRequestStaleError } from "../../permission-requests/registry.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAgentPool } from "./pools-store.js";

const log = createSubsystemLogger("routing/pool-assign");

export type ApplyPoolAssignDeps = {
  readPool?: typeof readAccountPool;
  writeAgentPool?: typeof writeAgentPool;
  writeSessionPool?: (sessionKey: string, poolId: string, coversChildren: boolean) => Promise<void>;
};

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

export async function applyPoolAssignRequest(
  change: PoolAssignRequestChange,
  deps: ApplyPoolAssignDeps = {},
): Promise<void> {
  const readPool = deps.readPool ?? readAccountPool;
  if (change.poolId !== DEFAULT_ACCOUNT_POOL_ID) {
    const livePool = readPool(change.poolId);
    if (!livePool) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: account pool ${change.poolName} (${change.poolId}) no longer exists.`,
        "pool-missing",
      );
    }
    if (livePool.name.trim() !== change.poolName.trim()) {
      throw new PermissionRequestStaleError(
        `Nothing was changed: account pool ${change.poolId} was renamed to ${livePool.name} since this was asked. Ask again.`,
        "pool-renamed",
      );
    }
  }

  if (change.targetKind === "agent") {
    (deps.writeAgentPool ?? writeAgentPool)(change.targetId, change.poolId);
    log.info(`evt=pool-assign-approved targetKind=agent target=${change.targetId} pool=${change.poolId}`);
    return;
  }

  await (deps.writeSessionPool ?? defaultWriteSessionPool)(change.targetId, change.poolId, change.coversChildren);
  log.info(
    `evt=pool-assign-approved targetKind=session target=${change.targetId} pool=${change.poolId} coversChildren=${change.coversChildren}`,
  );
}
