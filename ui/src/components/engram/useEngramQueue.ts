import { useCallback, useEffect, useRef, useState } from "react";

import { listEngramQueue, type EngramQueueItem } from "@/gateway/engramCoordinatorApi";
import { useGateway } from "@/gateway/hooks";

function message(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/** Every active and queued sleep run, read whole and again on each coordinator event. */
export function useEngramQueue(enabled: boolean) {
  const gateway = useGateway();
  const [items, setItems] = useState<EngramQueueItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);

  const refresh = useCallback(() => {
    if (!enabled) return;
    const id = ++requestId.current;
    void (async () => {
      const items: EngramQueueItem[] = [];
      let offset = 0;
      while (true) {
        const page = await listEngramQueue(gateway, { limit: 200, offset });
        items.push(...page.items);
        if (!page.hasMore || page.items.length === 0) break;
        offset += page.items.length;
      }
      return items;
    })().then(
      (items) => {
        if (id !== requestId.current) return;
        setItems(items);
        setError(null);
        setLoading(false);
      },
      (reason: unknown) => {
        if (id !== requestId.current) return;
        setError(message(reason));
        setLoading(false);
      },
    );
  }, [enabled, gateway]);

  useEffect(() => {
    refresh();
    if (!enabled) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = gateway.on("engram.coordinator.updated", () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        refresh();
      }, 200);
    });
    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, [enabled, gateway, refresh]);

  return { items, loading, error, refresh };
}
