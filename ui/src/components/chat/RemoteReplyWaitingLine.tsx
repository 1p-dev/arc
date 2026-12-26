// The quiet line under the person's last message while an agent on another
// installation has not answered yet.
//
// It sits where the progress line would, in the progress line's face, and it is
// deliberately less than one: no spinner and no animation, because a wait can
// last an hour and an idle chat must stay render-idle (`dev-skills/ui-design`).
// When to show it is `hooks/useRemoteReplyWaiting`'s; the provider hands down
// the agent's name while it holds and null otherwise.
import { useChatRemoteReplyWaiting } from "@/components/assistant-ui/AgentRuntimeProvider";
import { remoteReplyWaitingWords } from "@/lib/a2a-connections";
import { EasedChange } from "./EasedChange";

export function RemoteReplyWaitingLine() {
  const agentDisplayName = useChatRemoteReplyWaiting();
  return (
    <EasedChange on={agentDisplayName ?? ""}>
      {agentDisplayName ? (
        <p role="status" className="font-mono text-sm text-muted-foreground" data-remote-reply-waiting="true">
          {remoteReplyWaitingWords(agentDisplayName)}
        </p>
      ) : null}
    </EasedChange>
  );
}
