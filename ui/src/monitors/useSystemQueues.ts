import { useCallback, useEffect, useRef, useState } from "react";
import { useFeatures, useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { SYSTEM_QUEUES_METHOD, type QueuesStaleReason, type SystemQueuesStatus } from "./system-queues";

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
  /** When the reading on screen arrived, by this browser's clock. */
  receivedAtMs: number | null;
  /** Set while the reading on screen predates the connection now in place. */
  stale: QueuesStaleReason | null;
  /** The last failure; the previous reading stays on screen beside it. */
  error: string | null;
}

interface Held {
  status: SystemQueuesStatus;
  receivedAtMs: number;
  /** The connection the reading came over (see `connection` below). */
  connection: number;
}

/**
 * `system.queues.status` for the Manage -> System page, the way the page polls
 * its history: one fetch on connect, then `useVisiblePolling`, which stops
 * while the tab is hidden and refreshes on return. Page-local, so no shared
 * monitor: only this page reads it.
 *
 * At most one request is out at a time: a tick while one is outstanding is
 * skipped, and the outstanding reply is always applied unless the hook has
 * unmounted or the connection changed. Dropping an older reply for a newer
 * request instead froze the card exactly when it mattered: in a stall every
 * reply takes longer than the poll, so every one was dropped.
 */
export function useSystemQueues(): SystemQueuesReading {
  const gw = useGateway();
  const { status: connectionStatus } = useGatewayStatus();
  const features = useFeatures();
  const connected = connectionStatus === "connected";
  const capable = (features?.methods ?? []).includes(SYSTEM_QUEUES_METHOD);
  const enabled = connected && capable;

  // A number per connection: it moves on every change of client or of
  // connected-ness, so a reply that set out over an earlier connection is
  // dropped and a reading from before a disconnect reads as stale. Derived at
  // render time (ui/AGENTS.md), so the caption turns stale in the same commit
  // as the status that made it so.
  const [connection, setConnection] = useState({ gw, connected, id: 0 });
  let connectionId = connection.id;
  if (connection.gw !== gw || connection.connected !== connected) {
    connectionId = connection.id + 1;
    setConnection({ gw, connected, id: connectionId });
  }

  const [held, setHeld] = useState<Held | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useRef({ mounted: true, connection: connectionId, inFlight: null as number | null });
  live.current.connection = connectionId;

  useEffect(() => {
    const current = live.current;
    current.mounted = true;
    return () => {
      current.mounted = false;
    };
  }, []);

  const fetchStatus = useCallback(() => {
    const current = live.current;
    if (!enabled) return;
    // One outstanding request per connection; a new connection may ask at once.
    if (current.inFlight === current.connection) return;
    const sentOn = current.connection;
    current.inFlight = sentOn;
    const settle = () => {
      if (current.inFlight === sentOn) current.inFlight = null;
      return current.mounted && current.connection === sentOn;
    };
    gw.request(SYSTEM_QUEUES_METHOD, {}).then(
      (res) => {
        if (!settle()) return;
        if (res.ok && res.payload) {
          setHeld({ status: res.payload as SystemQueuesStatus, receivedAtMs: Date.now(), connection: sentOn });
          setError(null);
        } else {
          setError(res.error?.message ?? `${SYSTEM_QUEUES_METHOD} failed`);
        }
      },
      (err: unknown) => {
        if (!settle()) return;
        setError(err instanceof Error ? err.message : String(err));
      },
    );
  }, [gw, enabled]);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus, connectionId]);
  useVisiblePolling(fetchStatus, enabled, SYSTEM_QUEUES_POLL_MS);

  const stale: QueuesStaleReason | null = !held
    ? null
    : !connected
      ? "disconnected"
      : held.connection !== connectionId
        ? "reconnected"
        : null;

  return {
    capable,
    status: held?.status ?? null,
    receivedAtMs: held?.receivedAtMs ?? null,
    stale,
    error,
  };
}
