// The quiet line under a reply the runtime says has stopped moving (#778).
//
// It sits where the progress line would, like `RemoteReplyWaitingLine`, and
// says one thing: the reply looks stuck, and Stop ends it. The runtime decides
// (`logging/diagnostic.ts`: no progress for its stuck threshold) and never
// stops the turn itself; `useChatSync` drops the line the moment the turn moves
// again or the run ends. No spinner and no animation: a stuck chat must stay
// render-idle (`dev-skills/ui-design`).
import { useChatReplyStuck } from "@/components/assistant-ui/AgentRuntimeProvider";

const STUCK_REPLY_WORDS = "This reply looks stuck. Press Stop to end it, then send your message again.";

export function StuckReplyLine() {
  if (!useChatReplyStuck()) return null;
  return (
    <p role="status" className="font-mono text-sm text-muted-foreground" data-reply-stuck="true">
      {STUCK_REPLY_WORDS}
    </p>
  );
}
