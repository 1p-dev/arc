import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import { markModelCatalogChanged, subscribeModelCatalogRevision } from "@/gateway/modelCatalogRevision";
import { NO_POOL_CONTEXT, parsePoolContext, type PoolContext } from "@/gateway/poolContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";

/**
 * One existing chat's account pool facts and the write that changes them, for a page that has the chat's session key
 * and nothing else (Chat settings: its pages share no state, so this asks the runtime itself). It reads what the
 * composer's chip reads (`routing.test` with the chat's key: the pool in force and why, the chat's own pool, its
 * project's policy) and asks again when a route, a pool or the config changes, so the two always agree.
 */
export function useSessionPools(sessionKey: string | null): {
  context: PoolContext;
  loading: boolean;
  /** Write the chat's own pool (null clears it) and, when given, whether helpers follow it; true when it took effect. */
  apply: (poolId: string | null, opts?: { coversChildren?: boolean }) => Promise<boolean>;
  /** Change only whether helpers follow the chat's own pool. */
  setCoversChildren: (next: boolean) => Promise<boolean>;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const [state, setState] = useState<{ forKey: string | null; context: PoolContext; loading: boolean }>({
    forKey: null,
    context: NO_POOL_CONTEXT,
    loading: true,
  });
  const generation = useRef(0);

  const reload = useCallback(async () => {
    if (!sessionKey || !connected) return;
    const mine = ++generation.current;
    try {
      const agentId = parseAgentIdFromKey(sessionKey);
      const res = await gw.request("routing.test", {
        context: { chatSessionKey: sessionKey, ...(agentId ? { agentId } : {}) },
      });
      if (mine !== generation.current) return;
      setState({ forKey: sessionKey, context: res.ok ? parsePoolContext(res.payload) : NO_POOL_CONTEXT, loading: false });
    } catch {
      if (mine !== generation.current) return;
      setState((current) => ({ ...current, forKey: sessionKey, loading: false }));
    }
  }, [connected, gw, sessionKey]);

  useEffect(() => {
    if (!sessionKey || !connected) return;
    void reload();
    const unsubRevision = subscribeModelCatalogRevision(() => void reload());
    const unsubRouting = gw.on("routing.changed", () => void reload());
    return () => {
      generation.current += 1;
      unsubRevision();
      unsubRouting();
    };
  }, [connected, gw, reload, sessionKey]);

  const write = useCallback(
    async (patch: Record<string, unknown>): Promise<boolean> => {
      if (!sessionKey) return false;
      try {
        const res = await gw.request("sessions.patch", { key: sessionKey, ...patch });
        if (!res.ok) {
          toast.error((res.error as { message?: string } | undefined)?.message ?? "Could not change this chat's account pool.");
          return false;
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Could not change this chat's account pool.");
        return false;
      }
      // The composer's chip and the model picker read the same route: tell them, and read it again here.
      markModelCatalogChanged();
      void reload();
      return true;
    },
    [gw, reload, sessionKey],
  );

  const apply = useCallback(
    (poolId: string | null, opts?: { coversChildren?: boolean }) =>
      write({ poolId, ...(opts?.coversChildren !== undefined ? { poolCoversChildren: opts.coversChildren } : {}) }),
    [write],
  );
  const setCoversChildren = useCallback((next: boolean) => write({ poolCoversChildren: next }), [write]);

  // A page opened on another chat shows nothing of the last one's pool while the new answer is on its way.
  const current = state.forKey === sessionKey;
  return {
    context: current ? state.context : NO_POOL_CONTEXT,
    loading: !current || state.loading,
    apply,
    setCoversChildren,
  };
}
