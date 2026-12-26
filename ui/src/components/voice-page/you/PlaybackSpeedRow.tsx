import { useState } from "react";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useIsMobile } from "@/hooks/use-mobile";
import { AUDIO_PLAYBACK_RATES, chooseAudioPlaybackRate, readAudioPlaybackRate } from "@/lib/audio-playback-rate";
import { VoiceSettingRow } from "../VoiceSettingRow";

const OPTIONS = AUDIO_PLAYBACK_RATES.map((rate) => ({ value: String(rate), label: `${rate}×` }));

/**
 * How fast every voice message and spoken reply plays, as a player's speed button sets it, kept in this browser. A phone
 * has no room for six choices side by side, so there they are a list.
 */
export function PlaybackSpeedRow() {
  const phone = useIsMobile();
  const [rate, setRate] = useState(() => readAudioPlaybackRate());
  const choose = (next: string) => {
    if (chooseAudioPlaybackRate(Number(next))) setRate(Number(next));
  };
  return (
    <VoiceSettingRow
      name="playback-speed"
      title="Playback speed"
      help="For every voice message and spoken reply."
      control={
        phone ? (
          <Select value={String(rate)} onValueChange={choose}>
            <SelectTrigger aria-label="Playback speed" className="h-11 w-28 text-xs">
              <SelectValue>{`${rate}×`}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <SegmentedFilter<string> label="Playback speed" value={String(rate)} options={OPTIONS} onChange={choose} onCard />
        )
      }
    />
  );
}
