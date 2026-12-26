import { useId, type ReactNode } from "react";
import { Check, Cpu, Route as RouteIcon, Sparkles, type LucideIcon } from "lucide-react";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { PickerChoice } from "./pickerChoice";
import { CHIP_BASE, CHIP_TONE, OK_TEXT } from "./pickerStyles";

type Kind = PickerChoice["kind"];

/** The line's icon is the highlighted segment's own. */
const KIND_ICON: Record<Kind, LucideIcon> = { model: Cpu, routing: RouteIcon, auto: Sparkles };

/**
 * The picker's sticky bottom bar. It holds the choice of who picks the
 * model for this chat, which used to be two rows under the search field
 * ("Follow routing" and "Auto"), and the Use button that applies whatever is
 * highlighted. Use is grey while the highlighted choice is the one the chat
 * already has.
 *
 *  - This model: the model highlighted in the list, kept for this chat.
 *  - Your routing: the operator's routing chooses, as it does for any chat.
 *  - Auto: a new chat only; the decision model reads the first message and
 *    picks the model and effort. A chat whose model Auto chose shows it as
 *    the chat's own choice, saying what Auto chose.
 *
 * The bar sits clear of a phone's home indicator (the safe-area inset).
 * `segments` false leaves the choice out (a harness chat, whose choice is
 * always a model): the line and Use alone.
 */
export function ModelUseBar({
  draft,
  segments = true,
  unnamedLabel = "Your routing",
  offerAuto,
  autoUnavailable,
  description,
  canUse,
  inUse,
  onChoose,
  onUse,
}: {
  draft: PickerChoice;
  segments?: boolean;
  /** The segment for a chat that names no model. */
  unnamedLabel?: string;
  /** A new chat whose decision model can answer. */
  offerAuto: boolean;
  /** Why Auto is shown but cannot be chosen now (no chat model is used automatically), in one short line. */
  autoUnavailable?: string;
  /** One plain line on what Use would do; a model's name is set in bold. */
  description: ReactNode;
  canUse: boolean;
  /** The highlighted choice is the chat's own. */
  inUse: boolean;
  onChoose: (kind: Kind) => void;
  onUse: () => void;
}) {
  const describedBy = useId();
  const options: { value: Kind; label: string; disabled?: boolean }[] = [
    { value: "model", label: "This model" },
    { value: "routing", label: unnamedLabel },
    ...(offerAuto ? [{ value: "auto" as const, label: "Auto", disabled: autoUnavailable !== undefined }] : []),
  ];
  const Icon = KIND_ICON[draft.kind];
  return (
    <div
      data-model-use-bar
      className="shrink-0 border-t border-input bg-popover px-4 pb-3 pt-3"
    >
      {/* One row on a desktop: the segments and Use, level with each other,
          the line under both. A phone stacks them (segments, the line, then a
          full-width Use a finger can reach). */}
      <div className="grid grid-cols-1 gap-x-3 gap-y-2.5 sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-y-2">
        {segments && (
          <div className="min-w-0 sm:col-start-1 sm:row-start-1">
            <SegmentedFilter
              fill
              value={draft.kind}
              options={options}
              label="Who chooses the model for this chat"
              describedBy={describedBy}
              onChange={onChoose}
              itemClassName="px-2"
            />
          </div>
        )}
        <p
          id={describedBy}
          className={cn(
            "flex min-h-[2.25rem] items-center gap-2 rounded-[9px] px-2.5 py-1.5 text-[13px] leading-[1.35] text-foreground sm:min-h-0",
            // With no segments the line takes their place, level with Use.
            segments ? "sm:col-span-2 sm:row-start-2" : "sm:col-start-1 sm:row-start-1",
            CHIP_TONE,
          )}
        >
          <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1">{description}</span>
          {inUse && (
            <span className={cn(CHIP_BASE, "gap-1 bg-background", OK_TEXT)}>
              <Check className="h-3 w-3" strokeWidth={2.25} aria-hidden />
              In use
            </span>
          )}
        </p>
        {offerAuto && autoUnavailable ? (
          <p data-auto-unavailable className="px-1 text-[12px] leading-snug text-muted-foreground sm:col-span-2 sm:row-start-3">
            {autoUnavailable}
          </p>
        ) : null}
        <Button
          type="button"
          data-model-use
          disabled={!canUse}
          onClick={onUse}
          // The segments' track is 34px with 10px corners; Use matches it
          // exactly on a desktop and grows to a touch target on a phone.
          className="h-11 w-full rounded-[10px] sm:col-start-2 sm:row-start-1 sm:h-[34px] sm:w-28"
        >
          Use
        </Button>
      </div>
    </div>
  );
}
