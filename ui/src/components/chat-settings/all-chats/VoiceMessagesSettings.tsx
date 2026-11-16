import { useCallback, useId } from "react";
import { toast } from "sonner";
import { Link } from "react-router-dom";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { VoiceOptionsBody } from "@/components/chat/VoiceOptionsBody";
import { useVoiceSettings } from "@/contexts/VoiceSettingsContext";
import { useAudioInputDevices } from "@/hooks/useAudioInputDevices";
import { useSpeakBackMode } from "@/hooks/useSpeakBackMode";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";
import { PlaybackSpeedRow } from "./PlaybackSpeedRow";
import { useChatAgent } from "./useChatAgent";

/**
 * Chat settings › All chats › Voice › Voice messages (Frank, 2026-11-16: "we need the voice message settings (the whole
 * thing) in the voice settings for chat modal too"): the Voice options beside the chat input, the same body
 * (`VoiceOptionsBody`), then the playback speed, the same row as Messages'. Each says where it applies: Speak back is
 * this chat's, the rest are this browser's, for every chat, and the voice replies speak in is the agent's (Calls,
 * above) or, for an agent with none of its own, the Speech list, which is the same for every agent.
 */
export function VoiceMessagesSettings({
  sessionKey,
  agentId: givenAgentId,
  readOnly = false,
}: {
  sessionKey: string | null;
  agentId?: string;
  /** A read-only chat takes no Speak back: its mode is not the reader's to change. */
  readOnly?: boolean;
}) {
  const headingId = useId();
  const { settings, update } = useVoiceSettings();
  const { agent, agentId } = useChatAgent(sessionKey, givenAgentId);
  // Speak back is a chat's own mode, so it shows in a chat the person can change; a new chat has none yet.
  const speakBackHere = Boolean(sessionKey) && !readOnly;
  // Only an agent that speaks here has replies spoken (ChatAgentVoice says why the others do not).
  const speaks = Boolean(agent) && !agent?.sandbox && !isRemoteAgent(agent!) && agent?.id !== PASSTHROUGH_AGENT_ID;
  const speakBack = useSpeakBackMode(sessionKey ?? undefined, agentId);
  const inputDevices = useAudioInputDevices(true);
  const onSpeakBackChange = useCallback(
    (enabled: boolean) => {
      void speakBack.setEnabled(enabled).catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : "Could not change Speak back mode.");
      });
    },
    [speakBack],
  );

  return (
    <section aria-labelledby={headingId} data-voice-messages className="space-y-3">
      <SubsectionHeader
        headingId={headingId}
        title="Voice messages"
        description={
          speakBackHere
            ? "Speak back is this chat's. The rest are kept in this browser, for every chat."
            : "Kept in this browser, for every chat. Speak back is set in each chat that can change."
        }
      />
      <VoiceOptionsBody
        hideSpeakBack={!speakBackHere}
        speakBackEnabled={speakBack.enabled}
        speakBackPending={speakBack.loading || speakBack.updating}
        onSpeakBackChange={onSpeakBackChange}
        continueListeningEnabled={settings.continueListeningEnabled}
        onContinueListeningChange={(continueListeningEnabled) => update({ continueListeningEnabled })}
        autoSubmitEnabled={settings.autoSubmitEnabled}
        onAutoSubmitChange={(autoSubmitEnabled) => update({ autoSubmitEnabled })}
        autoSubmitSensitivity={settings.autoSubmitSensitivity}
        onAutoSubmitSensitivityChange={(autoSubmitSensitivity) => update({ autoSubmitSensitivity })}
        inputDevices={inputDevices}
        inputDeviceId={settings.recordingInputDeviceId}
        onInputDeviceChange={(recordingInputDeviceId) => update({ recordingInputDeviceId })}
        voiceShortcut={settings.voiceShortcut}
        onVoiceShortcutChange={(voiceShortcut) => update({ voiceShortcut })}
      />
      <div className={SECTION_LIST_CLASS}>
        <PlaybackSpeedRow />
      </div>
      {speaks ? (
        <p className="text-xs text-muted-foreground" data-voice-messages-voice>
          Replies are spoken on this agent&apos;s own voice provider when it has one, under Calls above; otherwise on the{" "}
          <Link to="/admin/voice" className="font-medium text-primary hover:underline">
            Speech list
          </Link>
          , which is the same for every agent.
        </p>
      ) : null}
    </section>
  );
}
