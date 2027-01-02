import { Link } from "react-router-dom";
import { agentVoicePath } from "../voice-page-tabs";
import { ReadFailed } from "../ReadFailed";
import { VoiceSettingRow } from "../VoiceSettingRow";
import { noVoiceAccount } from "./agent-voice-words";
import { AgentVoiceProblems } from "./AgentVoiceProblems";
import { ChangeVoiceButton } from "./ChangeVoiceButton";
import { useAgentVoiceNow, type AgentVoiceNow } from "./useAgentVoiceNow";

/** Its kind of call in two words, only once the runtime has answered for a call. */
function callWords({ voice, answers, answersFailed, fastCalls }: AgentVoiceNow): string | undefined {
  if (answers?.call?.refusal || (answers?.call && noVoiceAccount(voice))) return "Calls can’t start";
  if (fastCalls === undefined) return answersFailed ? "Its calls could not be read" : undefined;
  return fastCalls ? "Fast calls" : "Standard calls";
}

/**
 * An agent's voice in one row, for the places outside the Voice page that show it (the agent's own page and Chat
 * settings): its voice, its kind of call, linked to its pane where that is changed, and Change.
 */
export function AgentVoiceSummaryRow({ agentId, name, calls = true }: { agentId: string; name: string; calls?: boolean }) {
  const now = useAgentVoiceNow(agentId);
  const { loading, readFailed, readAgain } = now.voice;
  const title = `${name}’s voice`;
  if (loading) return <VoiceSettingRow name="agent-voice" title={title} />;
  if (readFailed) {
    return (
      <VoiceSettingRow name="agent-voice" title={title}>
        <ReadFailed onRetry={readAgain}>Its voice could not be read.</ReadFailed>
      </VoiceSettingRow>
    );
  }
  const kind = calls ? callWords(now) : undefined;
  return (
    <VoiceSettingRow
      name="agent-voice"
      title={title}
      help={
        <>
          {now.title}
          {now.provider ? `, on ${now.provider}` : ""}.
          {kind ? (
            <>
              {" "}
              <Link to={agentVoicePath(agentId)} className="underline underline-offset-2 hover:text-foreground">
                {kind}
              </Link>
              .
            </>
          ) : null}
        </>
      }
      control={<ChangeVoiceButton agentName={name} now={now} />}
      under={<AgentVoiceProblems now={now} />}
    />
  );
}
