import { useId, useState } from "react";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { AUDIO_PLAYBACK_RATES, chooseAudioPlaybackRate, readAudioPlaybackRate } from "@/lib/audio-playback-rate";
import type { ChatSettingsPageProps } from "../contract";
import { ChatAgentVoice } from "./ChatAgentVoice";
import { ChatWideSettingRow } from "./ChatWideSettingRow";

/** "1×", "1.25×": a speed as the player's button says it. */
const rateLabel = (rate: number) => `${rate}×`;

/**
 * All chats › Messages: what every chat does with the messages that come and go. First the chat's agent's own voice
 * (`ChatAgentVoice`, Voice for <agent>: Frank, 2026-11-15, "add voice settings to the all chats settings in chat
 * modal popup - for the specific agent we're on"), then the speed voice messages play at, gathered from a player's
 * speed button, which still sets it, and kept in this browser. The agent's part stands first, as Permissions for
 * <agent> does on Security; there is no default voice for all agents, so no Global settings divider. The warning
 * before sending something that looks like a key moved to Security (Frank, 2026-11-15: "Display/Messages/Security").
 * Recording, and whether an agent answers aloud (Speak back), stay in the voice options beside the chat input.
 */
export default function AllChatsMessagesPage({ sessionKey, agentId }: ChatSettingsPageProps) {
  const voiceHeading = useId();
  const [rate, setRate] = useState(() => readAudioPlaybackRate());

  return (
    <div data-all-chats-messages className="space-y-10">
      <ChatAgentVoice sessionKey={sessionKey} agentId={agentId} />

      <section aria-labelledby={voiceHeading} className="space-y-3">
        <SubsectionHeader
          headingId={voiceHeading}
          title="Voice messages"
          description="Recording, and whether an agent answers aloud, are in the voice options beside the chat input."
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
    </div>
  );
}
