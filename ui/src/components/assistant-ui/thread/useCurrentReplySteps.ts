import { useContext, useMemo } from "react";
import { useAuiState } from "@assistant-ui/store";

import { buildProgressEntries, progressLogEntries } from "@/lib/progress-entries";

import { CurrentReplyContext } from "./contexts";

/**
 * How many steps the reply the thread is producing has taken so far: the
 * entries its progress log would list (thoughts, tool calls, each skill or
 * toolset loaded, progress notes), from the same derivation the progress line
 * reads, so the swarm behind the composer and the line above it count the
 * same things. Zero before the reply exists.
 */
export function useCurrentReplySteps(): number {
  const replyId = useContext(CurrentReplyContext);
  const content = useAuiState((s) =>
    replyId ? s.thread.messages.find((message) => message.id === replyId)?.content : undefined,
  );
  return useMemo(
    () => (Array.isArray(content) ? progressLogEntries(buildProgressEntries(content, { isRunning: true })).length : 0),
    [content],
  );
}
