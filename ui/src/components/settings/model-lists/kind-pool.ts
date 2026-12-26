import { useMemo } from "react";
import { DEFAULT_POOL_ID, useAccountPools } from "@/gateway/accountPools";
import type { ListedKind } from "@/gateway/kindLists";

type PoolKinds = { name?: string; disabledKinds?: Partial<Record<string, boolean>> };

/**
 * The pool's name when it has a kind switched off, so nothing of the kind runs by itself. What a call listens with and
 * its live models are the pool's Live calls use, so switching that off switches them off too.
 */
export function kindOffIn(pool: PoolKinds | undefined, kind: ListedKind): string | undefined {
  const off = pool?.disabledKinds;
  const viaCalls = (kind === "call-listening" || kind === "realtime") && off?.["live-voice"] === true;
  return off?.[kind] === true || viaCalls ? (pool?.name ?? "Default Pool") : undefined;
}

/** Whether the installation's own account pool has a kind switched off, by the pool's name. */
export function useKindOffInPool(): (kind: ListedKind) => string | undefined {
  const { pools, defaultPoolId } = useAccountPools();
  return useMemo(() => {
    const pool =
      pools.find((entry) => entry.id === defaultPoolId || entry.isDefault || entry.id === DEFAULT_POOL_ID) ?? pools[0];
    return (kind) => kindOffIn(pool, kind);
  }, [pools, defaultPoolId]);
}
