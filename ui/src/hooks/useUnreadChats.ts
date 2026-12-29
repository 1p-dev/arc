import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useFeatures, useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { createThrottledTask, type ThrottledTask } from "@/lib/throttledTask";
import { mayChangeUnread, readUnreadSummary, UNREAD_SUMMARY_METHOD, type UnreadChats } from "@/lib/unread-chats";

/** At most one read of a count in this long, however many messages come. */
export const UNREAD_CHATS_WINDOW_MS = 5_000;

/**
 * One agent's count, or every agent's (""), for everybody who shows it: the app rail and the chat list ask once
 * between them, and what they both hear is gathered into one read.
 */
interface SharedCount {
  unread: UnreadChats | null;
  /** The latest read, so that a slow answer never replaces a newer one. */
  turn: number;
  redraws: Set<() => void>;
  /** Who shows it now. */
  readers: number;
  read: () => void;
  /** Asks again, once per window; there while somebody shows the count. */
  again: ThrottledTask | null;
}

const counts = new WeakMap<GatewayClient, Map<string, SharedCount>>();

function sharedCount(gateway: GatewayClient, agentId: string): SharedCount {
  let ofGateway = counts.get(gateway);
  if (!ofGateway) counts.set(gateway, (ofGateway = new Map()));
  const held = ofGateway.get(agentId);
  if (held) return held;
  const count: SharedCount = {
    unread: null,
    turn: 0,
    redraws: new Set(),
    readers: 0,
    read: () => {
      const turn = ++count.turn;
      const take = (next: UnreadChats | null) => {
        if (turn === count.turn) tell(count, next);
      };
      gateway.request(UNREAD_SUMMARY_METHOD, agentId ? { agentId } : {})
        .then((res) => take(res.ok ? readUnreadSummary(res.payload) : null), () => take(null));
    },
    again: null,
  };
  ofGateway.set(agentId, count);
  return count;
}

function tell(count: SharedCount, next: UnreadChats | null): void {
  count.unread = next;
  for (const changed of [...count.redraws]) changed();
}

/** Nobody shows it any more, or the connection is gone: an answer still under way belongs to what was. */
function drop(count: SharedCount): void {
  count.again?.cancel();
  count.again = null;
  count.turn += 1;
  tell(count, null);
}

/**
 * How many of the person's own chats hold something unread, in all and per project, with `agentId` that agent's alone.
 * Null while not known, and again when a read fails or the connection is gone: an old number is never drawn. Read on
 * connecting, on the events that can change a count, and when the window is seen again.
 */
export function useUnreadChats(agentId: string | null = null, wanted = true): UnreadChats | null {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const known = useFeatures()?.methods.includes(UNREAD_SUMMARY_METHOD) === true;
  const readable = wanted && known && status === "connected";
  const count = sharedCount(gateway, agentId ?? "");

  const subscribe = useCallback((changed: () => void) => {
    count.redraws.add(changed);
    return () => { count.redraws.delete(changed); };
  }, [count]);
  const unread = useSyncExternalStore(subscribe, () => count.unread);

  useEffect(() => {
    if (!readable) return;
    count.readers += 1;
    if (!count.again) {
      count.again = createThrottledTask(count.read, { windowMs: UNREAD_CHATS_WINDOW_MS, leading: true });
      count.again.request();
    }
    const seen = () => {
      if (document.visibilityState === "visible") count.again?.request();
    };
    document.addEventListener("visibilitychange", seen);
    return () => {
      document.removeEventListener("visibilitychange", seen);
      count.readers -= 1;
      if (count.readers === 0) drop(count);
    };
  }, [count, readable]);

  useOrchestrationEvents(
    useCallback(
      (event) => {
        if (readable && mayChangeUnread(event)) count.again?.request();
      },
      [count, readable],
    ),
  );

  return readable ? unread : null;
}
