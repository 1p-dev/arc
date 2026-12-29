import {
  SEGMENTED_ITEM_CLASS,
  SEGMENTED_ITEM_ON_CARD_CLASS,
  SEGMENTED_TRACK_CLASS,
} from "@/components/segmented-track";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";

export type SegmentedFilterOption<Value extends string> = {
  value: Value;
  label: string;
  /** Shown after the label ("Assigned 37") where the side's size is known. */
  count?: number;
  /** Shown but not choosable; the caller says why on screen. */
  disabled?: boolean;
  /** Tooltip text, useful when the label may truncate. */
  title?: string;
  /** Truncate a long label with an ellipsis instead of widening the segment. */
  truncate?: boolean;
  /** Extra classes for this segment alone. */
  className?: string;
};

/**
 * A short filter as the segmented control the agent's Skills tab uses: one
 * muted track, the chosen word on a raised chip. For a filter of a few
 * options, in place of a dropdown. Pressing the chosen segment again keeps it.
 */
export function SegmentedFilter<Value extends string>({
  value,
  onChange,
  options,
  label,
  describedBy,
  disabled,
  className,
  itemClassName,
  onCard = false,
  fill = false,
}: {
  value: Value;
  onChange: (value: Value) => void;
  options: ReadonlyArray<SegmentedFilterOption<Value>>;
  label: string;
  /** The id of a line on screen that says what the choice does. */
  describedBy?: string;
  /** The choice is shown and cannot be changed (a read-only chat). */
  disabled?: boolean;
  /** Extra classes on the track itself. */
  className?: string;
  /** Added to every segment alike, such as `SEGMENTED_ITEM_FIGURE_CLASS` for a choice of short figures. */
  itemClassName?: string;
  /** The control stands on a card, not the page: in dark its chip lifts (`segmented-track.ts`). */
  onCard?: boolean;
  /** The control spans its container, its segments sharing the width alike (a choice heading a column). */
  fill?: boolean;
}) {
  return (
    <ToggleGroup
      type="single"
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next) onChange(next as Value);
      }}
      aria-label={label}
      aria-describedby={describedBy}
      className={cn(SEGMENTED_TRACK_CLASS, fill && "flex w-full", className)}
    >
      {options.map((option) => (
        <ToggleGroupItem
          key={option.value}
          value={option.value}
          disabled={option.disabled}
          title={option.title}
          className={cn(
            SEGMENTED_ITEM_CLASS,
            onCard && SEGMENTED_ITEM_ON_CARD_CLASS,
            fill && "min-w-0 flex-1",
            option.truncate && "min-w-0 overflow-hidden",
            option.disabled && "opacity-50",
            itemClassName,
            option.className,
          )}
        >
          {option.truncate ? <span className="min-w-0 truncate">{option.label}</span> : option.label}
          {option.count !== undefined ? (
            // The margin is the gap on screen (a flex row drops a lone space); the space is for the
            // segment's name, which reads "Assigned 37" and not "Assigned37".
            <>
              {" "}
              <span className="ml-1 tabular-nums text-muted-foreground">{option.count}</span>
            </>
          ) : null}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
