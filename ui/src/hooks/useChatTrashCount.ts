import { useCallback, useEffect, useRef, useState } from "react";

import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { getChatTrashCount, isChatTrashLifecycleAction } from "@/lib/chat-trash";

/**
 * The sidebar's Trash badge. It follows the project scope in the global
 * header the same way the Trash page does: the selected project's count, or
 * the instance total under All projects. One `trash.count` request per scope
 * change or settled burst of Trash lifecycle events; nothing while the scope
 * is still unresolved, so a stale global number never paints over a project.
 */
export function useChatTrashCount(): number {
  const gateway = useGateway();
  const { ready: projectScopeReady, scopeProjectId } = useProject();
  const [count, setCount] = useState(0);
  const eventRefreshTimerRef = useRef<number | null>(null);
  const requestGeneration = useRef(0);

  const refresh = useCallback(() => {
    const generation = ++requestGeneration.current;
    if (gateway.status !== "connected") {
      setCount(0);
      return;
    }
    if (!projectScopeReady) return;
    void getChatTrashCount(gateway, scopeProjectId ? { projectId: scopeProjectId } : {}).then(
      (next) => {
        if (generation === requestGeneration.current) setCount(next);
      },
      () => {
        if (generation === requestGeneration.current) setCount(0);
      },
    );
  }, [gateway, projectScopeReady, scopeProjectId]);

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
