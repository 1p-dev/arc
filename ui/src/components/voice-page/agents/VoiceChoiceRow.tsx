import { useId } from "react";
import { MODEL_ROW_HOVER_FILL, MODEL_ROW_PRIMARY_FILL } from "@/components/model-row-surface";
import { RadioGroupItem } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils";
import type { VoiceSample } from "./useAgentVoiceNow";
import type { useVoiceSample } from "./useVoiceSample";
import { VoiceSampleButton } from "./VoiceSampleButton";

/** One voice to choose, inside the window's radio group: its name, a line about it, and its sample where it has one. */
export function VoiceChoiceRow({
  value,
  name,
  line,
  selected,
  sample,
  player,
}: {
  value: string;
  name: string;
  line?: string;
  selected: boolean;
  sample: VoiceSample | undefined;
  player: ReturnType<typeof useVoiceSample>;
}) {
  const id = useId();
  return (
    <div
      className={cn(
        "flex items-center gap-2 pl-4 pr-2 transition-colors",
        selected ? MODEL_ROW_PRIMARY_FILL : MODEL_ROW_HOVER_FILL,
      )}
    >
      <RadioGroupItem id={id} value={value} data-voice-choice={value} aria-labelledby={`${id}-name`} className="shrink-0" />
      <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer py-2">
        <span id={`${id}-name`} className="block truncate text-sm font-medium text-foreground">
          {name}
        </span>
        {line ? <span className="block truncate text-xs text-muted-foreground">{line}</span> : null}
      </label>
      {sample ? <VoiceSampleButton sample={sample} player={player} /> : null}
    </div>
  );
}
