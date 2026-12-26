import { useId, type Ref } from "react";
import { EitherLine } from "@/components/EitherLine";
import { Switch } from "@/components/ui/switch";
import type { PlanWords } from "@/lib/planQuestion";
import { cn } from "@/lib/utils";

/**
 * The switch that asks whether an account is on a plan, with what the answer
 * means for the bill under it. One switch for the connect screen, the card in
 * the chat (`compact`) and the account's window, so the three ask one question.
 */
export function PlanSwitch({
  words,
  onPlan,
  onChange,
  disabled,
  compact,
  note,
  switchRef,
}: {
  words: PlanWords;
  onPlan: boolean;
  onChange: (onPlan: boolean) => void;
  disabled?: boolean;
  /** The chat card's smaller text and switch. */
  compact?: boolean;
  /** One more line, where the switch doesn't show what is saved. */
  note?: string;
  switchRef?: Ref<HTMLButtonElement>;
}) {
  const id = useId();
  const lineId = `${id}-line`;
  const noteId = `${id}-note`;
  return (
    <div data-plan-switch className="flex items-start justify-between gap-3">
      <div className="min-w-0 space-y-0.5">
        <label htmlFor={id} className={cn("block font-medium text-foreground", compact ? "text-xs" : "text-sm")}>
          {words.label}
        </label>
        <EitherLine
          id={lineId}
          showOn={onPlan}
          on={words.on}
          off={words.off}
          className={cn("text-muted-foreground", compact ? "text-[11px]" : "text-xs leading-relaxed")}
        />
        {note ? (
          <p id={noteId} data-plan-switch-note className={cn("text-foreground", compact ? "text-[11px]" : "text-xs leading-relaxed")}>
            {note}
          </p>
        ) : null}
      </div>
      <Switch
        ref={switchRef}
        id={id}
        size={compact ? "sm" : "default"}
        checked={onPlan}
        disabled={disabled}
        onCheckedChange={onChange}
        aria-describedby={note ? `${lineId} ${noteId}` : lineId}
        className={compact ? "relative before:absolute before:-inset-x-2 before:-inset-y-3 before:content-['']" : undefined}
      />
    </div>
  );
}
