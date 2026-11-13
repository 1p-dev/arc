import { useId, useState } from "react";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { Switch } from "@/components/ui/switch";
import { readApiKeyWarningDisabled, writeApiKeyWarningDisabled } from "@/lib/api-key-exposure";
import { AUDIO_PLAYBACK_RATES, chooseAudioPlaybackRate, readAudioPlaybackRate } from "@/lib/audio-playback-rate";
import type { ChatSettingsPageProps } from "../contract";
import { ChatWideSettingRow } from "./ChatWideSettingRow";

/** "1×", "1.25×": a speed as the player's button says it. */
const rateLabel = (rate: number) => `${rate}×`;

/**
 * All chats › Messages: what every chat does with the messages that come and go. Gathered from where each was
 * before: the speed voice messages play at (set from a player's speed button, which still sets it), and the warning
 * before sending something that looks like a key (turned off from the warning's "Don't warn me again", which still
 * does, and until now with no way back on). Both are kept in this browser. Recording and the voice an agent answers
 * in stay in the voice options beside the chat input, where they are used.
 */
export default function AllChatsMessagesPage(_props: ChatSettingsPageProps) {
  const voiceHeading = useId();
  const sendingHeading = useId();
  const [rate, setRate] = useState(() => readAudioPlaybackRate());
  const [warn, setWarn] = useState(() => !readApiKeyWarningDisabled());

  return (
    <div data-all-chats-messages className="space-y-10">
      <section aria-labelledby={voiceHeading} className="space-y-3">
        <SubsectionHeader
          headingId={voiceHeading}
          title="Voice messages"
          description="Recording, and the voice an agent answers in, are in the voice options beside the chat input."
        />
        <div className={SECTION_LIST_CLASS}>
          <ChatWideSettingRow
            title="Playback speed"
            help="How fast every voice message and spoken reply plays, as a player's speed button sets it. In this browser."
            control={() => (
              <SegmentedFilter<string>
                label="Playback speed"
                value={String(rate)}
                options={AUDIO_PLAYBACK_RATES.map((value) => ({ value: String(value), label: rateLabel(value) }))}
                onChange={(next) => {
                  if (chooseAudioPlaybackRate(Number(next))) setRate(Number(next));
                }}
                onCard
              />
            )}
          />
        </div>
      </section>

      <section aria-labelledby={sendingHeading} className="space-y-3">
        <SubsectionHeader headingId={sendingHeading} title="Before you send" />
        <div className={SECTION_LIST_CLASS}>
          <ChatWideSettingRow
            title="Warn about keys"
            help="Ask before sending a message that looks like it holds a password, an API key or a private key. In this browser."
            control={(titleId) => (
              <Switch
                aria-labelledby={titleId}
                checked={warn}
                onCheckedChange={(next) => {
                  writeApiKeyWarningDisabled(!next);
                  setWarn(next);
                }}
                data-all-chats-key-warning
              />
            )}
          />
        </div>
      </section>
    </div>
  );
}
