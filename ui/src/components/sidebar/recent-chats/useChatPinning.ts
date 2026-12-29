import { useCallback, useContext, useEffect, useMemo, useState, type RefObject } from "react";
import { toast } from "sonner";
import { GatewayContext } from "@/gateway/store";
import { sessionTitle } from "@/components/session-helpers";
import { orderRowsByKeys } from "@/hooks/useChatFolders";
import type { TaggedSessionRow } from "@/monitors/hooks";
import { displayTitle } from "./session-rows";

/**
 * Pin state for the sidebar's chat list.
 *
 * Pinning is optimistic: the row moves the instant it is clicked and the
 * request follows. `optimisticPins`/`optimisticUnpins` are the difference
 * between what the operator has asked for and what the server has confirmed,
 * and they clear themselves once a refetch brings the server into agreement.
 * A request that fails rolls back only its own keys, so one failure in a bulk
 * pin does not undo the rest.
 *
 * `busyKeys` is owned by the caller because hide and delete write to it too.
 */
export interface ChatPinning {
  /** Keys the server has confirmed as pinned. */
  pinnedKeys: Set<string>;
  /** Keys pinned as far as the operator is concerned, optimism included. */
  effectivePinnedKeys: Set<string>;
  /** Pinned rows in the operator's chosen order. */
  pinnedSessions: TaggedSessionRow[];
  pinChats: (sessionKeys: readonly string[]) => Promise<void>;
  unpinChats: (sessionKeys: readonly string[]) => Promise<void>;
}

export function useChatPinning({
  serverPinnedSessions,
  allServerPinnedKeys,
  sessions,
  pinnedOrder,
  availableSessionsRef,
  refetch,
  setBusyKeys,
}: {
  /** Pinned rows from the dedicated `isPinned: true` query, so they are not
   *  limited to the recent-chats window. */
  serverPinnedSessions: TaggedSessionRow[];
  /** Every pinned chat's key from the server, including pins hidden by the
   *  active filter (such as read pins under Unread), so row menus still know
   *  they are pinned. */
  allServerPinnedKeys?: ReadonlySet<string>;
  sessions: TaggedSessionRow[];
  pinnedOrder: readonly string[];
  /** By ref, not by value: the map is derived downstream of the pinned keys
   *  this hook produces, so it does not exist yet at call time. Pinning only
   *  reads it when the operator clicks, by which point it is populated. */
  availableSessionsRef: RefObject<Map<string, TaggedSessionRow>>;
  refetch: () => void;
  setBusyKeys: (update: (previous: Set<string>) => Set<string>) => void;
}): ChatPinning {
  const gw = useContext(GatewayContext);
  const pinnedKeys = useMemo(() => {
    const keys = new Set(serverPinnedSessions.map((s) => s.key));
    if (allServerPinnedKeys) {
      for (const key of allServerPinnedKeys) keys.add(key);
    }
    for (const session of sessions) {
      if (session.isPinned) keys.add(session.key);
    }
    return keys;
  }, [allServerPinnedKeys, serverPinnedSessions, sessions]);

  const [optimisticPins, setOptimisticPins] = useState<Set<string>>(new Set());
  const [optimisticUnpins, setOptimisticUnpins] = useState<Set<string>>(new Set());
  const effectivePinnedKeys = useMemo(() => {
    const merged = new Set(pinnedKeys);
    optimisticPins.forEach((k) => merged.add(k));
    optimisticUnpins.forEach((k) => merged.delete(k));
    return merged;
  }, [pinnedKeys, optimisticPins, optimisticUnpins]);

  // Pinned sessions (includes optimistic pins, excludes optimistic unpins)
  const pinnedSessions = useMemo(() => {
    const fromServer = serverPinnedSessions.filter((s) => !optimisticUnpins.has(s.key));
    const extra = sessions.filter((s) => optimisticPins.has(s.key) && !pinnedKeys.has(s.key));
    return orderRowsByKeys([...fromServer, ...extra], pinnedOrder);
  }, [serverPinnedSessions, sessions, optimisticPins, optimisticUnpins, pinnedKeys, pinnedOrder]);

  // Clear optimistic state once server catches up. A pin also clears when the
  // chat is in neither list: the ordinary list drops a chat once it is
  // pinned, so a pin the pinned list does not carry shows nowhere, and held
  // on it would mark the chat pinned for good. Unpinned from anywhere else,
  // the chat came back INTO Pinned under a menu that said Unpin (#766).
  const loadedKeys = useMemo(() => new Set(sessions.map((s) => s.key)), [sessions]);
  useEffect(() => {
    if (optimisticPins.size === 0 && optimisticUnpins.size === 0) return;
    setOptimisticPins((prev) => {
      const next = new Set<string>();
      prev.forEach((k) => { if (!pinnedKeys.has(k) && loadedKeys.has(k)) next.add(k); });
      return next.size === prev.size ? prev : next;
    });
    setOptimisticUnpins((prev) => {
      const next = new Set<string>();
      prev.forEach((k) => { if (pinnedKeys.has(k)) next.add(k); });
      return next.size === prev.size ? prev : next;
    });
  }, [pinnedKeys, loadedKeys, optimisticPins, optimisticUnpins]);

  const pinChats = useCallback(async (sessionKeys: readonly string[]) => {
    const chats = [...new Set(sessionKeys)].flatMap((key) => {
      if (effectivePinnedKeys.has(key)) return [];
      const session = availableSessionsRef.current?.get(key);
      if (!session) return [];
      const rawTitle = sessionTitle(session);
      return [{ key, title: displayTitle(rawTitle) }];
    });
    if (chats.length === 0) return;

    const chatKeys = chats.map((chat) => chat.key);
    setBusyKeys((previous) => {
      const next = new Set(previous);
      chatKeys.forEach((key) => next.add(key));
      return next;
    });
    setOptimisticPins((previous) => {
      const next = new Set(previous);
      chatKeys.forEach((key) => next.add(key));
      return next;
    });
    setOptimisticUnpins((previous) => {
      const next = new Set(previous);
      chatKeys.forEach((key) => next.delete(key));
      return next;
    });

    try {
      const results = await Promise.allSettled(chats.map(async (chat) => {
        const response = await gw.request("session_index.pin", {
          sessionKey: chat.key,
          label: chat.title,
        });
        if (!response.ok) {
          throw new Error(response.error?.message ?? "The chat could not be pinned.");
        }
      }));
      const failedKeys = results.flatMap((result, index) => (
        result.status === "rejected" ? [chats[index].key] : []
      ));
      if (failedKeys.length > 0) {
        setOptimisticPins((previous) => {
          const next = new Set(previous);
          failedKeys.forEach((key) => next.delete(key));
          return next;
        });
        toast.error(
          failedKeys.length === 1
            ? "A chat could not be pinned"
            : `${failedKeys.length} chats could not be pinned`,
        );
      }
      const pinnedCount = chats.length - failedKeys.length;
      if (pinnedCount > 0) {
        toast.success(pinnedCount === 1 ? "Chat pinned" : `${pinnedCount} chats pinned`);
      }
    } finally {
      refetch();
      setBusyKeys((previous) => {
        const next = new Set(previous);
        chatKeys.forEach((key) => next.delete(key));
        return next;
      });
    }
  }, [availableSessionsRef, effectivePinnedKeys, gw, refetch, setBusyKeys]);

  const unpinChats = useCallback(async (sessionKeys: readonly string[]) => {
    const chatKeys = [...new Set(sessionKeys)].filter((key) => effectivePinnedKeys.has(key));
    if (chatKeys.length === 0) return;
    setBusyKeys((previous) => {
      const next = new Set(previous);
      chatKeys.forEach((key) => next.add(key));
      return next;
    });
    setOptimisticPins((previous) => {
      const next = new Set(previous);
      chatKeys.forEach((key) => next.delete(key));
      return next;
    });
    setOptimisticUnpins((previous) => {
      const next = new Set(previous);
      chatKeys.forEach((key) => next.add(key));
      return next;
    });

    try {
      const results = await Promise.allSettled(chatKeys.map(async (sessionKey) => {
        const response = await gw.request("session_index.unpin", { sessionKey });
        if (!response.ok) {
          throw new Error(response.error?.message ?? "The chat could not be unpinned.");
        }
      }));
      const failedKeys = results.flatMap((result, index) => (
        result.status === "rejected" ? [chatKeys[index]] : []
      ));
      if (failedKeys.length > 0) {
        setOptimisticUnpins((previous) => {
          const next = new Set(previous);
          failedKeys.forEach((key) => next.delete(key));
          return next;
        });
        toast.error(
          failedKeys.length === 1
            ? "A chat could not be unpinned"
            : `${failedKeys.length} chats could not be unpinned`,
        );
      }
    } finally {
      refetch();
      setBusyKeys((previous) => {
        const next = new Set(previous);
        chatKeys.forEach((key) => next.delete(key));
        return next;
      });
    }
  }, [effectivePinnedKeys, gw, refetch, setBusyKeys]);

  return { pinnedKeys, effectivePinnedKeys, pinnedSessions, pinChats, unpinChats };
}
