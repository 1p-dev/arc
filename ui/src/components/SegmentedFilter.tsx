import { SEGMENTED_ITEM_CLASS, SEGMENTED_TRACK_CLASS } from "@/components/segmented-track";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

export type SegmentedFilterOption<Value extends string> = {
  value: Value;
  label: string;
  /** Shown after the label ("Assigned 37") where the side's size is known. */
  count?: number;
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
}: {
  value: Value;
  onChange: (value: Value) => void;
  options: ReadonlyArray<SegmentedFilterOption<Value>>;
  label: string;
  /** The id of a line on screen that says what the choice does. */
  describedBy?: string;
  /** The choice is shown and cannot be changed (a read-only chat). */
  disabled?: boolean;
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
      className={SEGMENTED_TRACK_CLASS}
    >
      {options.map((option) => (
        <ToggleGroupItem key={option.value} value={option.value} className={SEGMENTED_ITEM_CLASS}>
          {option.label}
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
