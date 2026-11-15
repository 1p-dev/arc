import { AlertTriangle } from "lucide-react";
import { Link } from "react-router-dom";
import { Notice, NoticeText } from "@/components/ui/notice";
import { VoiceLiveCallNotice } from "@/components/voice/VoiceLiveCallNotice";
import type { AgentVoice } from "./useAgentVoice";

/**
 * What stands between the agent and speaking, said above its voice settings in both of their homes: no voice bot on
 * the runtime, a provider this agent's calls run on that takes no live call (said before any call), and a saved voice
 * the account's plan refuses (the runtime's own sentence, until another voice is saved).
 */
export function AgentVoiceNotices({ voice }: { voice: AgentVoice }) {
  const { voiceEnabled, callConnections, voicePlan, config } = voice;
  return (
    <>
      {!voiceEnabled && (
        <Notice tone="warning" accent>
          <NoticeText>
            Voice mode is unavailable. Set <code className="font-mono text-xs bg-muted px-1 py-0.5 rounded">VOICE_BOT_URL</code> on the runtime to connect to the shared voice bot.
          </NoticeText>
        </Notice>
      )}
      <VoiceLiveCallNotice connections={callConnections} />
      {voicePlan?.refused && voicePlan.message && voicePlan.voiceId === config.ttsVoiceId && (
        <Notice role="status" tone="warning" accent>
          <AlertTriangle aria-hidden="true" />
          <NoticeText>{voicePlan.message}</NoticeText>
        </Notice>
      )}
    </>
  );
}

/** The agent's voice provider cannot serve: why, in the runtime's words where it gave some, and the way to connect it. */
export function VoiceProviderNotConnected({ voice }: { voice: AgentVoice }) {
  const { connection, providerLabel } = voice;
  return (
    <Notice data-voice-provider-not-connected>
      <NoticeText>
        {connection && "message" in connection ? connection.message : `${providerLabel ?? "No voice provider"} is not connected.`}{" "}
        Connect it on the{" "}
        <Link to="/admin/accounts" className="font-medium text-primary hover:underline">
          Accounts page
        </Link>{" "}
        to pick a voice.
      </NoticeText>
    </Notice>
  );
}
