import { useId, useState, type ReactNode } from "react";
import {
  SEGMENTED_ITEM_CLASS,
  SEGMENTED_ITEM_ON_CARD_CLASS,
  SEGMENTED_TRACK_CLASS,
} from "@/components/segmented-track";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { PEEK_OPEN_MS } from "@/hooks/useSidebarPeek";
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
  /** Rich dark label shown under the segment on hover and keyboard focus (never sets native `title`). */
  tooltip?: string;
  /** Truncate a long label with an ellipsis instead of widening the segment. */
  truncate?: boolean;
  /** Extra classes for this segment alone. */
  className?: string;
};

const SEGMENTED_TOOLTIP_CLASS =
  "block w-max max-w-[264px] border-[color:var(--rail-tooltip-border)] bg-[hsl(var(--rail-tooltip))] px-3 py-2 text-left text-xs font-normal leading-[1.45] text-[hsl(var(--rail-tooltip-foreground))] shadow-floating [--popover-arrow:var(--rail-tooltip)] [--popover-arrow-edge:var(--rail-tooltip-border)]";

function SegmentedTooltipItem({ tooltip, truncate, children }: { tooltip: string; truncate?: boolean; children: (describedBy?: string) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <Tooltip onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <span className={cn("inline-flex items-center", truncate ? "min-w-0 max-w-full" : "shrink-0")}>{children(open ? id : undefined)}</span>
      </TooltipTrigger>
      <TooltipContent compact arrow side="bottom" sideOffset={2} aria-label={tooltip} data-inbox-mode-label="" className={SEGMENTED_TOOLTIP_CLASS}>
        <span id={id} data-inbox-mode-label-text="">{tooltip}</span>
      </TooltipContent>
    </Tooltip>
  );
}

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
  const hasTooltips = options.some((option) => Boolean(option.tooltip));
  const group = (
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
      {options.map((option) => {
        const renderItem = (tooltipDescribedBy?: string) => (
          <ToggleGroupItem
            key={option.tooltip ? undefined : option.value}
            value={option.value}
            disabled={option.disabled}
            title={option.tooltip ? undefined : option.title}
            aria-describedby={tooltipDescribedBy}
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
        );
        return option.tooltip ? (
          <SegmentedTooltipItem key={option.value} tooltip={option.tooltip} truncate={option.truncate}>
            {renderItem}
          </SegmentedTooltipItem>
        ) : (
          renderItem()
        );
      })}
    </ToggleGroup>
  );
  return hasTooltips ? (
    <TooltipProvider delayDuration={PEEK_OPEN_MS} disableHoverableContent>
      {group}
    </TooltipProvider>
  ) : (
    group
  );
}
