import { Play, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { VoiceSample } from "./useAgentVoiceNow";
import type { useVoiceSample } from "./useVoiceSample";

/** Plays a voice's sample, or stops it: with words beside a voice in use, a round button in a list. */
export function VoiceSampleButton({
  sample,
  player,
  words = false,
}: {
  sample: VoiceSample;
  player: Pick<ReturnType<typeof useVoiceSample>, "playing" | "toggle">;
  words?: boolean;
}) {
  const playing = player.playing === sample.voiceId;
  const Icon = playing ? Square : Play;
  const label = `${playing ? "Stop" : "Hear"} ${sample.name}`;
  return (
    <Button
      type="button"
      variant={words ? "outline" : "ghost"}
      size={words ? "sm" : "icon"}
      aria-label={label}
      title={label}
      onClick={() => player.toggle(sample.voiceId, sample.url)}
      className={
        words
          ? "h-8 text-xs [@media(pointer:coarse)]:min-h-11"
          : "h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:size-11"
      }
    >
      <Icon aria-hidden="true" className="h-3.5 w-3.5" />
      {words ? (playing ? "Stop" : "Hear it") : null}
    </Button>
  );
}
