import { useId } from "react";
import { Check } from "lucide-react";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { PickerChoice } from "./pickerChoice";
import { OK_TEXT, TEXT_11 } from "./pickerStyles";

type Kind = PickerChoice["kind"];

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
 *    picks the model and effort.
 *
 * The bar sits clear of a phone's home indicator (the safe-area inset).
 */
export function ModelUseBar({
  draft,
  offerAuto,
  description,
  canUse,
  inUse,
  onChoose,
  onUse,
}: {
  draft: PickerChoice;
  /** A new chat whose decision model can answer. */
  offerAuto: boolean;
  /** One plain line on what Use would do, or that the chat already has it. */
  description: string;
  canUse: boolean;
  /** The highlighted choice is the chat's own. */
  inUse: boolean;
  onChoose: (kind: Kind) => void;
  onUse: () => void;
}) {
  const describedBy = useId();
  const options: { value: Kind; label: string }[] = [
    { value: "model", label: "This model" },
    { value: "routing", label: "Your routing" },
    ...(offerAuto ? [{ value: "auto" as const, label: "Auto" }] : []),
  ];
  return (
    <div
      data-model-use-bar
      className="shrink-0 border-t border-input bg-popover px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:gap-4">
        <div className="min-w-0 flex-1">
          <p className={cn("mb-1.5 text-muted-foreground", TEXT_11)}>This chat uses</p>
          <SegmentedFilter
            fill
            value={draft.kind}
            options={options}
            label="Who chooses the model for this chat"
            describedBy={describedBy}
            onChange={onChoose}
            itemClassName="px-2"
          />
          <p id={describedBy} className="mt-1.5 flex min-h-[2.5em] items-start gap-1.5 text-xs leading-[1.45] text-muted-foreground">
            {inUse && <Check className={cn("mt-px h-3.5 w-3.5 shrink-0", OK_TEXT)} strokeWidth={2} aria-hidden />}
            <span className="min-w-0">{description}</span>
          </p>
        </div>
        <Button
          type="button"
          data-model-use
          disabled={!canUse}
          onClick={onUse}
          className="h-11 w-full shrink-0 sm:h-9 sm:w-28"
        >
          Use
        </Button>
      </div>
    </div>
  );
}
