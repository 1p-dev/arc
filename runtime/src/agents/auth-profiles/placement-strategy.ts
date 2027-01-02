/**
 * How a pool spreads its chats over its accounts, and the account the operator keeps back (`auth.placement.reserve`).
 * Apart from the placer's wiring (`place-session-account.ts`), so the account order can ask it without loading plugins.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool } from "../routing/pools-store.js";
import { DEFAULT_PLACEMENT_STRATEGY, type PlacementStrategy } from "./placer.js";

type PlacementScope = { poolId?: string; listed?: boolean };

/**
 * The effective placement strategy: a pool's own override (`account_pools.placement`) when set, otherwise the
 * install-wide setting (`auth.placement.strategy`, spread by default). Unbound legacy harnesses (`listed: true`
 * without `poolId`) inherit the install-wide setting without reading Default Pool.
 */
export function resolvePlacementStrategy(cfg?: PlayerOneConfig, opts?: PlacementScope): PlacementStrategy {
  const poolId = opts?.poolId?.trim().toLowerCase() || (!opts?.listed ? DEFAULT_ACCOUNT_POOL_ID : undefined);
  if (poolId) {
    try {
      const poolPlacement = readAccountPool(poolId)?.placement;
      if (poolPlacement) {
        return poolPlacement;
      }
    } catch {
      // Fail open to the install-wide setting when routing.db is unavailable.
    }
  }
  return cfg?.auth?.placement?.strategy ?? DEFAULT_PLACEMENT_STRATEGY;
}

/** The account the owner keeps back while the pool's others have room; undefined unless the pool is on "reserve". */
export function reservedAccount(cfg: PlayerOneConfig | undefined, scope?: PlacementScope): string | undefined {
  const reserved = cfg?.auth?.placement?.reserve?.trim();
  return reserved && resolvePlacementStrategy(cfg, scope) === "reserve" ? reserved : undefined;
}

/** The same accounts in the same order, the one the owner keeps back last, unless `named` picks it on purpose. */
export function reservedLast(
  profileIds: readonly string[],
  cfg: PlayerOneConfig | undefined,
  scope?: PlacementScope & { named?: readonly string[] },
): string[] {
  const reserved = profileIds.length > 1 ? reservedAccount(cfg, scope) : undefined;
  return reserved && profileIds.includes(reserved) && !scope?.named?.includes(reserved)
    ? [...profileIds.filter((id) => id !== reserved), reserved]
    : [...profileIds];
}
