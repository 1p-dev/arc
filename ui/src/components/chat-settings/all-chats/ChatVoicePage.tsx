import { Link } from "react-router-dom";
import { toast } from "sonner";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { AgentVoiceSummaryRow } from "@/components/voice-page/agents/AgentVoiceSummaryRow";
import { NOT_VOICED, notVoiced } from "@/components/voice-page/agents/not-voiced";
import { SettingCheck } from "@/components/voice-page/SettingCheck";
import { VOICE_YOU_PATH } from "@/components/voice-page/voice-page-tabs";
import { VoiceSettingRow } from "@/components/voice-page/VoiceSettingRow";
import { useSpeakBackMode } from "@/hooks/useSpeakBackMode";
import type { ChatSettingsPageProps } from "../contract";
import { LoadingLine } from "../LoadingLine";
import { useChatAgent } from "./useChatAgent";

/**
 * Chat settings › All chats › Voice: the chat's agent's voice, with Change over the chat; Speak back, which is this
 * chat's alone; and the way to how you talk and listen. The full settings are the Voice page's.
 */
export default function ChatVoicePage({ sessionKey, agentId: givenAgentId, readOnly }: ChatSettingsPageProps) {
  const { roster, agentId, agent, name } = useChatAgent(sessionKey, givenAgentId);
  const reason = agent ? notVoiced(agent) : null;
  if (!roster) return <LoadingLine>Loading the voice settings…</LoadingLine>;
  return (
    <div data-chat-voice className={SECTION_LIST_CLASS}>
      {reason ? (
        <VoiceSettingRow name="agent-voice" title={`${name}’s voice`} help={NOT_VOICED[reason].text} />
      ) : (
        <AgentVoiceSummaryRow key={agentId} agentId={agentId} name={name} />
      )}
      {/* A chat's own mode: a new chat has none yet, and a reader can't change it. */}
      {sessionKey && !readOnly && !reason ? <SpeakBackRow sessionKey={sessionKey} agentId={agentId} name={name} /> : null}
      <VoiceSettingRow
        name="you"
        title="How you talk and listen"
        help="Microphone, dictation, auto send, shortcut and playback speed."
        control={
          <Button asChild variant="outline" size="sm" className="h-8 text-xs [@media(pointer:coarse)]:min-h-11">
            <Link to={VOICE_YOU_PATH} aria-label="Open how you talk and listen">
              Open
            </Link>
          </Button>
        }
      />
    </div>
  );
}

function SpeakBackRow({ sessionKey, agentId, name }: { sessionKey: string; agentId: string; name: string }) {
  const speakBack = useSpeakBackMode(sessionKey, agentId);
  return (
    <VoiceSettingRow
      name="speak-back"
      title="Speak back"
      help={`${name} reads its replies aloud, in this chat only.`}
      control={(titleId) => (
        <SettingCheck
          labelledBy={titleId}
          checked={speakBack.enabled}
          pending={speakBack.loading || speakBack.updating}
          onChange={(enabled) => {
            speakBack.setEnabled(enabled).catch((error: unknown) => {
              toast.error(error instanceof Error ? error.message : "Could not change Speak back mode.");
            });
          }}
        />
      )}
    />
  );
}
