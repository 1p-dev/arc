// The quiet line under a reply the runtime says has stopped moving (#778).
//
// It sits where the progress line would, like `RemoteReplyWaitingLine`, and
// says one thing: the reply looks stuck, and Stop ends it. The runtime decides
// (`logging/diagnostic.ts`: no progress for its stuck threshold) and never
// stops the turn itself; `useChatSync` drops the line the moment the turn moves
// again or the run ends. No spinner and no animation: a stuck chat must stay
// render-idle (`dev-skills/ui-design`).
//
// What Stop does next depends on the queue. A message already waiting there goes
// next by itself (`settleComposerQueueOnStop` in the runtime's `chat.ts`), so the
// line must not ask for it again. A queue the person paused stays paused.
//
// Before the turn's first request the line says that the reply has not started,
// and does not point at Stop.
import { useChatComposer, useChatReplyStuck } from "@/components/assistant-ui/AgentRuntimeProvider";
import { EasedChange } from "./EasedChange";

const STUCK_REPLY_WORDS = "This reply looks stuck. Press Stop to end it, then send your message again.";
const STUCK_REPLY_QUEUED_WORDS = "This reply looks stuck. Press Stop to end it, and your queued message goes next.";
const STUCK_START_WORDS = "This reply looks stuck: it hasn't started yet.";

export function StuckReplyLine() {
  const stuck = useChatReplyStuck();
  const { queuedMessages, isQueuePaused } = useChatComposer();
  const goesNext =
    !isQueuePaused && queuedMessages.some((queued) => queued.kind === "message" && queued.agentRead !== true);
  return (
    <EasedChange on={stuck ? "stuck" : ""}>
      {stuck ? (
        <p role="status" className="font-mono text-sm text-muted-foreground" data-reply-stuck="true">
          {stuck === "starting" ? STUCK_START_WORDS : goesNext ? STUCK_REPLY_QUEUED_WORDS : STUCK_REPLY_WORDS}
        </p>
      ) : null}
    </EasedChange>
  );
}
