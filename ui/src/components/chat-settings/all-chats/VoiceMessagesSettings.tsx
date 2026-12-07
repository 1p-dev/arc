import { useCallback } from "react";
import { toast } from "sonner";
import { VoiceOptionsBody } from "@/components/chat/VoiceOptionsBody";
import { useVoiceSettings } from "@/contexts/VoiceSettingsContext";
import { useAudioInputDevices } from "@/hooks/useAudioInputDevices";
import { useSpeakBackMode } from "@/hooks/useSpeakBackMode";
import { PlaybackSpeedRow } from "./PlaybackSpeedRow";
import { useChatAgent } from "./useChatAgent";

/**
 * Chat settings › All chats › Voice › Voice messages (Frank, 2026-11-16: "we need the voice message settings (the whole
 * thing) in the voice settings for chat modal too", then "it needs tabs"): the Voice options beside the chat input, the
 * same body (`VoiceOptionsBody`) laid out as the house's settings rows, with the playback speed, the same row as
 * Messages', on the one surface. One line says where they apply: Speak back is this chat's, the rest this browser's.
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
  const { settings, update } = useVoiceSettings();
  const { agentId } = useChatAgent(sessionKey, givenAgentId);
  // Speak back is a chat's own mode, so it shows in a chat the person can change; a new chat has none yet.
  const speakBackHere = Boolean(sessionKey) && !readOnly;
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
    <section aria-label="Voice messages" data-voice-messages className="space-y-3">
      <p className="text-xs leading-[18px] text-muted-foreground" data-voice-messages-scope>
        {speakBackHere
          ? "Kept in this browser, for every chat, except Speak back, which is this chat's."
          : "Kept in this browser, for every chat."}
      </p>
      <VoiceOptionsBody
        layout="rows"
        composerMicMode={settings.composerMicMode}
        onComposerMicModeChange={(composerMicMode) => update({ composerMicMode })}
        hideSpeakBack={!speakBackHere}
        speakBackEnabled={speakBack.enabled}
        speakBackPending={speakBack.loading || speakBack.updating}
        onSpeakBackChange={onSpeakBackChange}
        continueListeningEnabled={settings.continueListeningEnabled}
        onContinueListeningChange={(continueListeningEnabled) => update({ continueListeningEnabled })}
        pauseAfterHandsFreeTurns={settings.pauseAfterHandsFreeTurns}
        onPauseAfterHandsFreeTurnsChange={(pauseAfterHandsFreeTurns) => update({ pauseAfterHandsFreeTurns })}
        autoSubmitEnabled={settings.autoSubmitEnabled}
        onAutoSubmitChange={(autoSubmitEnabled) => update({ autoSubmitEnabled })}
        autoSubmitSensitivity={settings.autoSubmitSensitivity}
        onAutoSubmitSensitivityChange={(autoSubmitSensitivity) => update({ autoSubmitSensitivity })}
        inputDevices={inputDevices}
        inputDeviceId={settings.recordingInputDeviceId}
        onInputDeviceChange={(recordingInputDeviceId) => update({ recordingInputDeviceId })}
        voiceShortcut={settings.voiceShortcut}
        onVoiceShortcutChange={(voiceShortcut) => update({ voiceShortcut })}
      >
        <PlaybackSpeedRow saysWhere={false} />
      </VoiceOptionsBody>
    </section>
  );
}
