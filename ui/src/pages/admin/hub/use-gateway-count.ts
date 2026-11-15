import { useCallback, useEffect, useRef, useState } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";

/** A count read from the runtime for a tile's hint. */
export type CountRead =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; count: number }
  | { kind: "error" };

/**
 * Read one count from the runtime while connected, once on arrival and again
 * on each reconnect and on `refreshOn` (a runtime event that says the count
 * moved). Nothing is asked while disconnected: the answer is "idle", not an
 * error. A later read keeps the last answer until the new one lands, so a hint
 * never blinks.
 */
export function useGatewayCount(read: (gateway: GatewayClient) => Promise<number>, refreshOn?: string): CountRead {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const [state, setState] = useState<CountRead>({ kind: "idle" });
  const readRef = useRef(read);
  readRef.current = read;
  const sequence = useRef(0);

  const load = useCallback(async () => {
    const id = ++sequence.current;
    setState((before) => (before.kind === "ready" ? before : { kind: "loading" }));
    try {
      const count = await readRef.current(gateway);
      if (id === sequence.current) setState({ kind: "ready", count });
    } catch {
      if (id === sequence.current) setState((before) => (before.kind === "ready" ? before : { kind: "error" }));
    }
  }, [gateway]);

  useEffect(() => {
    if (!connected) {
      sequence.current += 1;
      setState({ kind: "idle" });
      return;
    }
    void load();
  }, [connected, load]);

  useEffect(() => {
    if (!connected || !refreshOn || typeof gateway.on !== "function") return;
    return gateway.on(refreshOn, () => void load());
  }, [connected, gateway, load, refreshOn]);

  return state;
}
