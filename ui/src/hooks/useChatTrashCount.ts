import { useCallback, useEffect, useRef, useState } from "react";

import { useGateway } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { getChatTrashCount, isChatTrashLifecycleAction } from "@/lib/chat-trash";

export function useChatTrashCount(): number {
  const gateway = useGateway();
  const [count, setCount] = useState(0);
  const eventRefreshTimerRef = useRef<number | null>(null);

  const refresh = useCallback(() => {
    if (gateway.status !== "connected") {
      setCount(0);
      return;
    }
    void getChatTrashCount(gateway).then(setCount, () => setCount(0));
  }, [gateway]);

  useEffect(() => {
    refresh();
    return gateway.onStatus((status) => {
      if (status === "connected") refresh();
      else setCount(0);
    });
  }, [gateway, refresh]);

  const queueEventRefresh = useCallback(() => {
    if (eventRefreshTimerRef.current !== null) window.clearTimeout(eventRefreshTimerRef.current);
    eventRefreshTimerRef.current = window.setTimeout(() => {
      eventRefreshTimerRef.current = null;
      refresh();
    }, 750);
  }, [refresh]);

  useEffect(() => () => {
    if (eventRefreshTimerRef.current !== null) window.clearTimeout(eventRefreshTimerRef.current);
  }, []);

  useOrchestrationEvents(useCallback((event) => {
    if (
      event.type === "session_index.updated"
      && isChatTrashLifecycleAction(event.payload?.action)
    ) {
      queueEventRefresh();
    }
  }, [queueEventRefresh]));

  return count;
}
