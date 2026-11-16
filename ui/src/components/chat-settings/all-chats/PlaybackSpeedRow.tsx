import { useState } from "react";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { AUDIO_PLAYBACK_RATES, chooseAudioPlaybackRate, readAudioPlaybackRate } from "@/lib/audio-playback-rate";
import { ChatWideSettingRow } from "./ChatWideSettingRow";

/** "1×", "1.25×": a speed as the player's button says it. */
const rateLabel = (rate: number) => `${rate}×`;

/**
 * How fast every voice message and spoken reply plays, as a player's speed button sets it, kept in this browser. One
 * row for both of its places in Chat settings: All chats › Messages and All chats › Voice › Voice messages.
 */
export function PlaybackSpeedRow({ saysWhere = true }: { saysWhere?: boolean } = {}) {
  const [rate, setRate] = useState(() => readAudioPlaybackRate());
  return (
    <ChatWideSettingRow
      title="Playback speed"
      // Voice messages says once, over its rows, that they are kept in this browser.
      help={`How fast every voice message and spoken reply plays, as a player's speed button sets it.${saysWhere ? " In this browser." : ""}`}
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
  );
}
