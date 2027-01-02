import { useCallback, useEffect, useRef, useState } from "react";

import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";

const ACTIVE_REFRESH_MS = 5_000;

type ActiveRun = { sessionKey?: unknown };

function sessionKeysFromPayload(payload: unknown): Set<string> {
  if (!payload || typeof payload !== "object") return new Set();
  const runs = (payload as { runs?: unknown }).runs;
  if (!Array.isArray(runs)) return new Set();
  return new Set(
    runs
      .map((run) => (run && typeof run === "object" ? (run as ActiveRun).sessionKey : undefined))
      .filter((sessionKey): sessionKey is string => (
        typeof sessionKey === "string" && sessionKey.trim().length > 0
      )),
  );
}

/**
 * Read the runtime's current-process run authority without enriching chats.
 * It is enabled only while sidebar selection exists, so ordinary navigation
 * does not add another permanent poll.
 */
export function useActiveSessionKeys(enabled: boolean): {
  activeSessionKeys: Set<string>;
  loading: boolean;
  checked: boolean;
  refresh: () => Promise<Set<string>>;
} {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [activeSessionKeys, setActiveSessionKeys] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [checked, setChecked] = useState(false);
  const sequenceRef = useRef(0);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(async () => {
    if (status !== "connected") {
      throw new Error("The runtime is not connected, so running chats could not be checked.");
    }
    const sequence = ++sequenceRef.current;
    setLoading(true);
    try {
      const response = await gateway.request("sessions.active", {});
      if (!response.ok) {
        throw new Error(response.error?.message ?? "Running chats could not be checked.");
      }
      const keys = sessionKeysFromPayload(response.payload);
      if (sequence === sequenceRef.current) { setActiveSessionKeys(keys); setChecked(true); }
      return keys;
    } finally {
      if (sequence === sequenceRef.current) setLoading(false);
    }
  }, [gateway, status]);

  const queueRefresh = useCallback(() => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void refresh().catch(() => undefined);
    }, 120);
  }, [refresh]);

  useEffect(() => {
    if (!enabled) {
      sequenceRef.current += 1;
      setActiveSessionKeys(new Set());
      setLoading(false);
      setChecked(false);
      return;
    }
    void refresh().catch(() => undefined);
  }, [enabled, refresh]);

  useVisiblePolling(() => {
    void refresh().catch(() => undefined);
  }, enabled, ACTIVE_REFRESH_MS);

  useEffect(() => {
    if (!enabled || status !== "connected") return;
    const onAgent = (raw: unknown) => {
      const event = raw as { stream?: unknown; data?: { phase?: unknown; fallbackPending?: unknown } };
      if (event.stream !== "lifecycle") return;
      const phase = event.data?.phase;
      if (
        phase === "start"
        || phase === "end"
        || (phase === "error" && event.data?.fallbackPending !== true)
      ) {
        queueRefresh();
      }
    };
    const onChat = (raw: unknown) => {
      const state = (raw as { state?: unknown }).state;
      if (state === "aborted" || state === "final" || state === "error") queueRefresh();
    };
    const unsubscribeAgent = gateway.on("agent", onAgent);
    const unsubscribeChat = gateway.on("chat", onChat);
    const unsubscribeSessions = gateway.on("sessions.changed", queueRefresh);
    return () => {
      unsubscribeAgent();
      unsubscribeChat();
      unsubscribeSessions();
    };
  }, [enabled, gateway, queueRefresh, status]);

  useEffect(() => () => {
    sequenceRef.current += 1;
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
  }, []);

  return { activeSessionKeys, loading, checked, refresh };
}
