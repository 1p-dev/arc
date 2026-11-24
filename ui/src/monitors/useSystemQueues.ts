import { useCallback, useEffect, useRef, useState } from "react";
import { useFeatures, useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { SYSTEM_QUEUES_METHOD, type SystemQueuesStatus } from "./system-queues";

/**
 * Poll cadence for the Queues card. The windows are a minute long, so this is
 * what keeps "this minute so far", the busy lanes and the blocks live; the
 * payload is bounded on the runtime side (capped series, 20 lanes, 32 blocks).
 */
export const SYSTEM_QUEUES_POLL_MS = 5_000;

export interface SystemQueuesReading {
  /** False against a runtime that predates the method: the card is not drawn. */
  capable: boolean;
  status: SystemQueuesStatus | null;
  /** The last failure; the previous reading stays on screen beside it. */
  error: string | null;
}

/**
 * `system.queues.status` for the Manage -> System page, the way the page polls
 * its history: one fetch on connect, then `useVisiblePolling`, which stops
 * while the tab is hidden and refreshes on return. Page-local, so no shared
 * monitor: only this page reads it.
 */
export function useSystemQueues(): SystemQueuesReading {
  const gw = useGateway();
  const { status: connection } = useGatewayStatus();
  const features = useFeatures();
  const connected = connection === "connected";
  const capable = (features?.methods ?? []).includes(SYSTEM_QUEUES_METHOD);
  const enabled = connected && capable;

  const [status, setStatus] = useState<SystemQueuesStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const fetchStatus = useCallback(() => {
    if (!enabled) return;
    const id = ++seq.current;
    gw.request(SYSTEM_QUEUES_METHOD, {}).then(
      (res) => {
        if (id !== seq.current) return;
        if (res.ok && res.payload) {
          setStatus(res.payload as SystemQueuesStatus);
          setError(null);
        } else {
          setError(res.error?.message ?? `${SYSTEM_QUEUES_METHOD} failed`);
        }
      },
      (err: unknown) => {
        if (id !== seq.current) return;
        setError(err instanceof Error ? err.message : String(err));
      },
    );
  }, [gw, enabled]);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);
  useVisiblePolling(fetchStatus, enabled, SYSTEM_QUEUES_POLL_MS);

  return { capable, status, error };
}
