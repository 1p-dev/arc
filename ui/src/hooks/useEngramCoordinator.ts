import { useCallback, useEffect, useRef, useState } from "react";

import {
  getEngramCoordinatorStatus,
  type EngramCoordinatorSnapshot,
} from "@/gateway/engramCoordinatorApi";
import { useFeatures, useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";

const STATUS_BACKSTOP_MS = 60_000;

export type EngramCoordinatorState = {
  data: EngramCoordinatorSnapshot | null;
  loading: boolean;
  error: string | null;
  capable: boolean | null;
  refresh: () => void;
};

export function useEngramCoordinator(
  memoryLimit = 100,
  loadAllMemorySpaces = false,
): EngramCoordinatorState {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const features = useFeatures();
  const [data, setData] = useState<EngramCoordinatorSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);
  const hasData = useRef(false);
  const eventTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const connected = status === "connected";
  const capable = features === null
    ? null
    : features.methods.includes("engram.coordinator.status");

  const refresh = useCallback(() => {
    if (!connected || capable !== true) return;
    const id = ++requestId.current;
    if (!hasData.current) setLoading(true);
    void (async () => {
      const first = await getEngramCoordinatorStatus(gateway, {
        memoryLimit,
        memoryOffset: 0,
      });
      if (!loadAllMemorySpaces || !first.memorySpaces.hasMore) return first;

      const items = [...first.memorySpaces.items];
      let page = first.memorySpaces;
      while (page.hasMore) {
        const offset = page.offset + page.items.length;
        if (page.items.length === 0) break;
        const next = await getEngramCoordinatorStatus(gateway, {
          memoryLimit,
          memoryOffset: offset,
        });
        items.push(...next.memorySpaces.items);
        page = next.memorySpaces;
      }
      return {
        ...first,
        memorySpaces: {
          ...first.memorySpaces,
          items,
          hasMore: false,
          limit: items.length,
          offset: 0,
        },
      };
    })().then(
      (snapshot) => {
        if (id !== requestId.current) return;
        hasData.current = true;
        setData(snapshot);
        setError(null);
        setLoading(false);
      },
      (reason: unknown) => {
        if (id !== requestId.current) return;
        setError(reason instanceof Error ? reason.message : String(reason));
        setLoading(false);
      },
    );
  }, [capable, connected, gateway, loadAllMemorySpaces, memoryLimit]);

  useEffect(() => {
    if (!connected || capable !== true) {
      if (capable === false) setLoading(false);
      return;
    }
    refresh();
  }, [capable, connected, refresh]);

  useEffect(() => {
    if (capable !== true) return;
    const unsubscribe = gateway.on("engram.coordinator.updated", () => {
      if (eventTimer.current !== null) return;
      eventTimer.current = setTimeout(() => {
        eventTimer.current = null;
        refresh();
      }, 200);
    });
    return () => {
      unsubscribe();
      if (eventTimer.current !== null) clearTimeout(eventTimer.current);
      eventTimer.current = null;
    };
  }, [capable, gateway, refresh]);

  useVisiblePolling(refresh, connected && capable === true, STATUS_BACKSTOP_MS);

  return { data, loading, error, capable, refresh };
}
