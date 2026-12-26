import { useCallback, useEffect, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";

/**
 * "Search chats by meaning" (its page, `/admin/chat-meaning`), read and written through the runtime
 * (`chatMeaning.status`, `chatMeaning.set`, `chatMeaning.rebuild`). Mirrors
 * runtime/src/search/chat-meaning/control.ts; the page decides nothing the
 * runtime has not said.
 */

/** A model as the runtime names it: the provider as the Accounts page spells it, the model id and the vectors' key. */
export type ChatMeaningModel = { provider: string; model: string; key: string };

export type ChatMeaningStatus = {
  on: boolean;
  bound: ChatMeaningModel | null;
  first: ChatMeaningModel | null;
  rebuildTo: ChatMeaningModel | null;
  serving: boolean;
  reason?: string;
  /** The operator turned the bound model off for Memory search, ignored it, or both: paused, with its vectors kept. */
  modelOff?: "turned-off" | "ignored" | "turned-off-and-ignored";
  account?: string;
  units?: number;
  embedded?: number;
  problem?: string;
  /** The back-fill's measured pace, units a minute, while it is on and working; absent until measured. */
  ratePerMinute?: number;
  /** When the back-fill last stored vectors on the bound model, ISO; absent until a round has since a restart. */
  lastEmbeddedAt?: string;
};

/** The runtime's answer to a write: the new status, or why nothing changed. */
type Answer = { ok: boolean; status?: ChatMeaningStatus; error?: string };

type Response = { ok: boolean; payload?: unknown; error?: { message?: string } };

/**
 * While a back-fill or a rebuild is going and the page is visible, the status is read again this often, so the bar,
 * the count and the time left move; it stops once every chat is embedded, while the model cannot serve, and while
 * the page is hidden (`useVisiblePolling`). A failed round stays polled: the next one may work.
 */
export const BUSY_POLL_MS = 12_000;

export function stillEmbedding(status: ChatMeaningStatus | null): boolean {
  return Boolean(status?.on && status.serving && (status.embedded ?? 0) < (status.units ?? 0));
}

export function useChatMeaning() {
  const gw = useGateway();
  const { status: connection } = useGatewayStatus();
  const [status, setStatus] = useState<ChatMeaningStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const response = (await gw.request("chatMeaning.status", {})) as Response;
    if (response.ok) {
      setStatus((response.payload as { status: ChatMeaningStatus }).status);
      setError(null);
    } else {
      setError(response.error?.message ?? "The runtime did not answer.");
    }
  }, [gw]);

  useEffect(() => {
    if (connection === "connected") void refresh();
  }, [connection, refresh]);

  useVisiblePolling(() => void refresh(), connection === "connected" && stillEmbedding(status), BUSY_POLL_MS);

  /** Writes and takes the runtime's answer; throws with the runtime's words when it refuses. */
  const write = useCallback(
    async (method: "chatMeaning.set" | "chatMeaning.rebuild", params: Record<string, unknown>) => {
      const response = (await gw.request(method, params)) as Response;
      if (!response.ok) {
        throw new Error(response.error?.message ?? "The runtime refused it.");
      }
      const answer = response.payload as Answer;
      if (!answer.ok || !answer.status) {
        throw new Error(answer.error ?? "The runtime refused it.");
      }
      setStatus(answer.status);
    },
    [gw],
  );

  const setOn = useCallback((on: boolean) => write("chatMeaning.set", { on }), [write]);
  const rebuild = useCallback((to: string) => write("chatMeaning.rebuild", { to }), [write]);

  return { status, error, setOn, rebuild, refresh };
}
