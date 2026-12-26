import { VoiceShortcutOption } from "@/components/chat/VoiceShortcutOption";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { CallLanguagePicker } from "@/components/voice/CallLanguagePicker";
import { MicrophoneSelect } from "@/components/voice/MicrophoneSelect";
import { useVoiceSettings, type ComposerMicMode } from "@/contexts/VoiceSettingsContext";
import { useAudioInputDevices } from "@/hooks/useAudioInputDevices";
import { useVoiceShortcutSupported } from "@/hooks/useVoiceShortcut";
import {
  AUTO_SUBMIT_SENSITIVITY_OPTIONS,
  getAutoSubmitSilenceMs,
  type AutoSubmitSensitivity,
} from "@/lib/audio-auto-submit";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { SettingCheck } from "../SettingCheck";
import { VoiceGroup } from "../VoiceGroup";
import { VoiceSettingRow } from "../VoiceSettingRow";
import { PlaybackSpeedRow } from "./PlaybackSpeedRow";

const YOU_ASSIST = defineAssist({
  id: "voice-you",
  title: "Voice",
  coverage: {
    level: "info",
    notes: "These settings are kept in the operator's own browser: the assistant explains them and can't read or change them.",
  },
  summary:
    "Admin → Voice → You: how the person in this browser talks and listens. What a tap on the mic does (Dictate or " +
    "Voice note), the microphone, Auto send and its pause, Continue listening, the keyboard shortcut, the language " +
    "spoken on calls, and the playback speed. The options beside the mic in a chat change the same settings. Speak " +
    "back is on or off in each chat.",
  skills: ["ui-voice"],
  panel: {
    autoOpen: true,
    title: "Voice",
    placeholder: "Ask about talking and listening…",
    greeting: "I can explain these settings. They're kept in this browser, so changing them is yours to do.",
  },
  prompts: [
    {
      id: "explain-talking",
      label: "How do I talk to my agents?",
      prompt: "Explain the ways I can talk to my agents here: dictation, voice notes, hands-free listening and calls, and when to use each.",
    },
  ],
});

/** Voice > You: how you talk and listen, kept in this browser. The options beside the mic change the same settings. */
export function YouTab() {
  useAssistDefinition(YOU_ASSIST, "tab");
  const { settings, update } = useVoiceSettings();
  const microphones = useAudioInputDevices(true);
  // A phone has no keyboard to bind.
  const shortcutSupported = useVoiceShortcutSupported();
  const quiet = getAutoSubmitSilenceMs(settings.autoSubmitSensitivity) / 1000;

  return (
    <div className="max-w-3xl space-y-8">
      <VoiceGroup title="When you talk">
        <VoiceSettingRow
          name="mic-mode"
          title="When you tap the mic"
          help="Dictate types as you speak. A voice note sends the recording."
          control={
            <SegmentedFilter<ComposerMicMode>
              label="When you tap the mic"
              value={settings.composerMicMode}
              options={[
                { value: "dictate", label: "Dictate" },
                { value: "voice-note", label: "Voice note" },
              ]}
              onChange={(composerMicMode) => update({ composerMicMode })}
              onCard
            />
          }
        />
        {microphones.length > 1 ? (
          <VoiceSettingRow
            name="microphone"
            title="Microphone"
            help="For dictation, voice notes and calls."
            control={
              <MicrophoneSelect
                devices={microphones}
                value={settings.recordingInputDeviceId}
                onChange={(recordingInputDeviceId) => update({ recordingInputDeviceId })}
                className="w-52 max-w-full"
              />
            }
          />
        ) : null}
        <VoiceSettingRow
          name="auto-send"
          title="Auto send"
          help="Sends when you pause. Editing the text stops it."
          control={(titleId) => (
            <SettingCheck
              labelledBy={titleId}
              checked={settings.autoSubmitEnabled}
              onChange={(autoSubmitEnabled) => update({ autoSubmitEnabled })}
            />
          )}
        >
          {settings.autoSubmitEnabled ? (
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">Pause before sending</p>
              <SegmentedFilter<AutoSubmitSensitivity>
                label="Pause before sending"
                value={settings.autoSubmitSensitivity}
                options={AUTO_SUBMIT_SENSITIVITY_OPTIONS.map(({ id, label }) => ({ value: id, label }))}
                onChange={(autoSubmitSensitivity) => update({ autoSubmitSensitivity })}
                onCard
              />
              <p aria-live="polite" className="text-xs text-muted-foreground">
                Sends after {quiet} seconds of quiet.
              </p>
            </div>
          ) : null}
        </VoiceSettingRow>
        <VoiceSettingRow
          name="continue-listening"
          title="Continue listening"
          help="Listens again after each reply."
          control={(titleId) => (
            <SettingCheck
              labelledBy={titleId}
              checked={settings.continueListeningEnabled}
              onChange={(continueListeningEnabled) => update({ continueListeningEnabled })}
            />
          )}
        />
        {settings.continueListeningEnabled ? (
          <VoiceSettingRow
            name="pause-after-turns"
            title="Pause after a few hands-free turns"
            help="Stops listening after 3 turns until you tap the mic."
            control={(titleId) => (
              <SettingCheck
                labelledBy={titleId}
                checked={settings.pauseAfterHandsFreeTurns}
                onChange={(pauseAfterHandsFreeTurns) => update({ pauseAfterHandsFreeTurns })}
              />
            )}
          />
        ) : null}
        {shortcutSupported ? (
          <VoiceShortcutOption
            layout="rows"
            value={settings.voiceShortcut}
            onChange={(voiceShortcut) => update({ voiceShortcut })}
          />
        ) : null}
        <VoiceSettingRow
          name="call-language"
          title="Language you speak on calls"
          help="Automatic uses each agent’s language, then English."
          control={(titleId) => (
            <CallLanguagePicker
              labelledBy={titleId}
              value={settings.sttLanguage}
              onChange={(sttLanguage) => update({ sttLanguage })}
            />
          )}
        />
      </VoiceGroup>
      <VoiceGroup title="When you listen">
        <PlaybackSpeedRow />
        <VoiceSettingRow
          name="speak-back"
          title="Replies read aloud"
          help="Speak back is on or off in each chat, beside the message box."
        />
      </VoiceGroup>
    </div>
  );
}
