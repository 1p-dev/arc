import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import {
  chatPoolWrites,
  noteChatPoolWritten,
  subscribeChatPoolChanges,
  useChatPoolWrites,
} from "@/gateway/chatPoolChanges";
import { markModelCatalogChanged, subscribeModelCatalogRevision } from "@/gateway/modelCatalogRevision";
import { NO_POOL_CONTEXT, parsePoolContext, type PoolContext } from "@/gateway/poolContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { readDamagedChat } from "@/lib/damaged-chat";
import { normalizeQueueSnapshot } from "@/lib/server-composer-queue";

/**
 * One existing chat's account pool facts and the write that changes them, for a page that has the chat's session key
 * and nothing else (Chat settings: its pages share no state, so this asks the runtime itself). It reads what the
 * composer's chip reads (`routing.test` with the chat's key: the pool in force and why, the chat's own pool, its
 * project's policy) and asks again when the model-choice revision moves (a routing table change, which every pool write
 * announces, or a config change), or when the chat's row changed elsewhere, so the two always agree.
 */
export function useSessionPools(sessionKey: string | null): {
  context: PoolContext;
  loading: boolean;
  /** The pool was just written and `context` is from before: nothing may be picked against it until it is read again. */
  settling: boolean;
  /** The chat's stored settings can't be read, so nobody knows its pool. */
  damaged: boolean;
  /** Write the chat's own pool (null clears it) and, when given, whether helpers follow it; true when it took effect. */
  apply: (poolId: string | null, opts?: { coversChildren?: boolean }) => Promise<boolean>;
  /** Change only whether helpers follow the chat's own pool. */
  setCoversChildren: (next: boolean) => Promise<boolean>;
} {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const writes = useChatPoolWrites(sessionKey);
  const [state, setState] = useState<{
    forKey: string | null;
    context: PoolContext;
    loading: boolean;
    /** The chat's pool writes when `context` was asked for. */
    writes: number;
    damaged: boolean;
  }>({ forKey: null, context: NO_POOL_CONTEXT, loading: true, writes: 0, damaged: false });
  const generation = useRef(0);

  const reload = useCallback(async () => {
    if (!sessionKey || !connected) return;
    const mine = ++generation.current;
    const asked = chatPoolWrites(sessionKey);
    try {
      const agentId = parseAgentIdFromKey(sessionKey);
      const res = await gw.request("routing.test", {
        context: { chatSessionKey: sessionKey, ...(agentId ? { agentId } : {}) },
      });
      if (mine !== generation.current) return;
      setState({
        forKey: sessionKey,
        context: res.ok ? parsePoolContext(res.payload) : NO_POOL_CONTEXT,
        loading: false,
        writes: asked,
        damaged: res.ok && readDamagedChat(res.payload) !== null,
      });
    } catch {
      if (mine !== generation.current) return;
      // An answer about another chat, or from before the pool was written, says nothing about this one now.
      setState((current) => ({
        forKey: sessionKey,
        context: current.forKey === sessionKey && current.writes === asked ? current.context : NO_POOL_CONTEXT,
        loading: false,
        writes: asked,
        damaged: current.forKey === sessionKey && current.writes === asked && current.damaged,
      }));
    }
  }, [connected, gw, sessionKey]);

  useEffect(() => {
    if (!sessionKey || !connected) return;
    void reload();
    const unsubRevision = subscribeModelCatalogRevision(() => void reload());
    const unsubChanges = subscribeChatPoolChanges(sessionKey, () => void reload());
    return () => {
      generation.current += 1;
      unsubRevision();
      unsubChanges();
    };
  }, [connected, gw, reload, sessionKey]);

  const write = useCallback(
    async (patch: Record<string, unknown>): Promise<boolean> => {
      if (!sessionKey) return false;
      // The composer's chip and the model picker read the same route: tell them, and read it again here.
      const readAgain = () => {
        if ("poolId" in patch) noteChatPoolWritten(sessionKey);
        markModelCatalogChanged();
        void reload();
      };
      try {
        // A settings change that waits in the chat's queue is applied before the next message, over whatever is written
        // here meanwhile. So this one joins it there.
        const listed = await gw.request("chat.queue.list", { sessionKey });
        const queue = listed.ok ? normalizeQueueSnapshot(listed.payload, sessionKey) : null;
        if (!queue) {
          toast.error((listed.error as { message?: string } | undefined)?.message ?? "Could not change this chat's account pool.");
          return false;
        }
        const queued = queue.items.some((item) => item.kind === "session-settings");
        const res = queued
          ? await gw.request("chat.queue.enqueue", {
              sessionKey,
              idempotencyKey: crypto.randomUUID(),
              kind: "session-settings",
              patch,
            })
          : await gw.request("sessions.patch", { key: sessionKey, ...patch });
        if (res.ok && queued) toast.success("The account pool changes with this chat's next message.");
        if (!res.ok) {
          toast.error((res.error as { message?: string } | undefined)?.message ?? "Could not change this chat's account pool.");
          return false;
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Could not change this chat's account pool.");
        // No answer came, so it may have been stored all the same.
        readAgain();
        return false;
      }
      readAgain();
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
    settling: current && state.writes !== writes,
    damaged: current && state.damaged,
    apply,
    setCoversChildren,
  };
}
