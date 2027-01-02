import { useContext, useMemo } from "react";
import { useAuiState } from "@assistant-ui/store";
import { LatestTodoCallsContext } from "@/components/assistant-ui/thread/contexts";
import { findLatestTodoCallRenderKeys, joinTodoCallRenderKeys, splitTodoCallRenderKeys } from "@/components/chat/todo-visibility";
import { useMovedTodoLists } from "./chat-items-context";

/**
 * The to-do calls the thread draws: the newest of each list, and for a list shown somewhere else the call it was moved
 * from. Its line stays there, and the calls that follow draw nothing in the chat.
 */
export function useDrawnTodoCalls(): ReadonlySet<string> | null {
  const latest = useContext(LatestTodoCallsContext);
  const moved = useMovedTodoLists();
  const joined = useAuiState((s) =>
    moved.size === 0 ? null : joinTodoCallRenderKeys(findLatestTodoCallRenderKeys(s.thread.messages, moved)),
  );
  return useMemo(() => (joined === null ? latest : splitTodoCallRenderKeys(joined)), [joined, latest]);
}
