import { VoiceSettingRow } from "../VoiceSettingRow";
import { AgentVoiceProblems } from "./AgentVoiceProblems";
import { ChangeVoiceButton } from "./ChangeVoiceButton";
import type { AgentVoiceNow } from "./useAgentVoiceNow";
import { useVoiceSample } from "./useVoiceSample";
import { VoiceSampleButton } from "./VoiceSampleButton";

/** The agent's voice on its pane: what it is and what it is used for, its sample, and Change. */
export function AgentVoiceRow({ agentName, now }: { agentName: string; now: AgentVoiceNow }) {
  const player = useVoiceSample();
  return (
    <VoiceSettingRow
      name="voice"
      title="Voice"
      help={
        <>
          <span className="block text-base font-semibold leading-6 text-foreground" data-agent-voice-title>
            {now.title}
          </span>
          {now.about}
        </>
      }
      control={
        <>
          {now.sample ? <VoiceSampleButton sample={now.sample} player={player} words /> : null}
          <ChangeVoiceButton agentName={agentName} now={now} onOpen={player.stop} />
        </>
      }
      under={<AgentVoiceProblems now={now} />}
    />
  );
}
