import { useEffect, useState } from "react";
import { useRoutingApi } from "@/gateway/routing";

// The last order read, so a picker opened again paints in the operator's order
// at once instead of the built-in one for a round trip.
let lastRead: readonly string[] = [];

/**
 * The operator's provider order (the routing store's `providerOrder`, which the
 * Providers page writes), for the model pickers' group order. Read on mount and
 * again whenever `refreshKey` changes (the composer picker passes its open
 * state, so a reorder made on the Providers page shows the next time it opens).
 * Until a read answers, or when the routing store cannot, the pickers keep the
 * last order read, or their built-in order.
 *
 * Reads through `useRoutingApi` alone, not the connection-status hook, so the
 * many picker tests that stub `@/gateway/hooks` need nothing new.
 */
export function useOperatorProviderOrder(refreshKey?: unknown): readonly string[] {
  const routingApi = useRoutingApi();
  const [order, setOrder] = useState<readonly string[]>(lastRead);
  useEffect(() => {
    let cancelled = false;
    void routingApi.getTable().then(
      (table) => {
        lastRead = table.providerOrder ?? [];
        if (!cancelled) setOrder(lastRead);
      },
      () => {
        /* not connected yet, or the routing store cannot answer: keep what we have */
      },
    );
    return () => {
      cancelled = true;
    };
  }, [routingApi, refreshKey]);
  return order;
}
