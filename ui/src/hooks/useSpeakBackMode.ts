import { useCallback, useEffect, useRef, useState } from "react";

import { useGateway, useGatewayStatus } from "@/gateway/hooks";

type SpeakBackPayload = {
  enabled?: boolean;
  activationId?: string;
};

type ModeState = {
  scope: string;
  enabled: boolean;
  loading: boolean;
  updating: boolean;
};

function responseError(response: { error?: { message?: string }; payload?: unknown }): string {
  const payload = response.payload as { message?: string } | undefined;
  return response.error?.message ?? payload?.message ?? "Could not change Speak back mode.";
}

/** Read and update the session-scoped Speak back mode. */
export function useSpeakBackMode(sessionKey?: string, agentId?: string) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const scope = sessionKey && agentId ? `${agentId}|${sessionKey}` : "";
  const [state, setState] = useState<ModeState>(() => ({
    scope,
    enabled: false,
    loading: Boolean(scope),
    updating: false,
  }));
  const activationIdRef = useRef<string>();

  const currentState =
    state.scope === scope
      ? state
      : { scope, enabled: false, loading: Boolean(scope), updating: false };
  if (state.scope !== scope) {
    activationIdRef.current = undefined;
    setState(currentState);
  }

  useEffect(() => {
    if (!sessionKey || !agentId || status !== "connected") return;
    let cancelled = false;
    setState((current) => (current.scope === scope ? { ...current, loading: true } : current));

    void gateway
      .request("chat.mode", {
        action: "get",
        mode: "speak-back",
        sessionKey,
        agentId,
      })
      .then((response) => {
        if (cancelled) return;
        if (!response.ok) {
          setState((current) =>
            current.scope === scope ? { ...current, loading: false } : current,
          );
          return;
        }
        const payload = (response.payload ?? {}) as SpeakBackPayload;
        if (payload.enabled && typeof payload.activationId === "string") {
          activationIdRef.current = payload.activationId;
        } else if (!payload.enabled) {
          activationIdRef.current = undefined;
        }
        setState((current) =>
          current.scope === scope
            ? {
                ...current,
                enabled: payload.enabled === true,
                loading: false,
              }
            : current,
        );
      })
      .catch(() => {
        if (cancelled) return;
        setState((current) => (current.scope === scope ? { ...current, loading: false } : current));
      });

    return () => {
      cancelled = true;
    };
  }, [agentId, gateway, scope, sessionKey, status]);

  const setEnabled = useCallback(
    async (enabled: boolean) => {
      if (!sessionKey || !agentId) {
        throw new Error("This chat is not ready for Speak back mode yet.");
      }
      const previous = currentState.enabled;
      const activationId = enabled
        ? crypto.randomUUID()
        : (activationIdRef.current ?? crypto.randomUUID());
      if (enabled) activationIdRef.current = activationId;

      setState((current) =>
        current.scope === scope ? { ...current, enabled, updating: true } : current,
      );
      try {
        const response = await gateway.request("chat.mode", {
          action: "set",
          mode: "speak-back",
          sessionKey,
          agentId,
          enabled,
          activationId,
        });
        if (!response.ok) throw new Error(responseError(response));
        const payload = (response.payload ?? {}) as SpeakBackPayload;
        if (payload.enabled && typeof payload.activationId === "string") {
          activationIdRef.current = payload.activationId;
        } else if (!payload.enabled) {
          activationIdRef.current = undefined;
        }
        setState((current) =>
          current.scope === scope
            ? { ...current, enabled: payload.enabled === true, updating: false, loading: false }
            : current,
        );
      } catch (error) {
        setState((current) =>
          current.scope === scope
            ? { ...current, enabled: previous, updating: false, loading: false }
            : current,
        );
        throw error;
      }
    },
    [agentId, currentState.enabled, gateway, scope, sessionKey],
  );

  return {
    enabled: currentState.enabled,
    loading: currentState.loading,
    updating: currentState.updating,
    setEnabled,
  };
}
