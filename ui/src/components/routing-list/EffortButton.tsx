import { type ReactNode, useState } from "react";
import { ChevronDown, TriangleAlert } from "lucide-react";
import { EffortControl } from "@/components/chat/model-picker/EffortControl";
import { CHIP_BASE, CHIP_NEUTRAL } from "@/components/chat/model-picker/pickerStyles";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import { clampEffortToSpec, effortName, effortShape } from "@/lib/effort";
import { cn } from "@/lib/utils";
import type { EffortButtonProps } from "./types";

/**
 * A chain row's effort level, as the same control the chat's model picker
 * uses (Frank, 2026-11-14: "the 'effort' dropdown is ugly"). The row shows one
 * quiet button, "Effort Medium" or "Effort Default"; it opens the picker's
 * effort bar (a popover over the row, a bottom sheet on a phone) with a
 * "Use the default" button under it. Choosing applies at once, as it does in
 * the picker. A model with no levels to choose from has no button to press.
 *
 * A saved level the model does not offer is shown as saved, never as
 * "Default": the entry keeps it, so the button says it, with the note the
 * chain has always shown, "runs at High", naming the level the model is
 * clamped to (the runtime's clampEffortLevel, mirrored by clampEffortToSpec).
 */
export function EffortButton({ modelName, spec, level, onChange, disabled = false }: EffortButtonProps) {
  const [open, setOpen] = useState(false);
  const mobile = useIsMobile();
  const shape = effortShape(spec);
  const choosable = shape === "bar" || shape === "switch";
  const shown = level && spec?.levels.includes(level) ? level : null;
  // The level the model runs at for a saved level it does not offer; null when it offers it, or nothing is saved.
  const runsAt = level && !shown && spec && spec.levels.length > 0 ? clampEffortToSpec(level, spec) : null;
  const levelWord = (l: string) => (shape === "switch" ? (l === "off" ? "Off" : "On") : effortName(l));
  const word = level ? levelWord(level) : "Default";
  const runsAtWord = runsAt ? levelWord(runsAt) : null;

  // The picker's own control shows the model's levels and its one level in force; the default is the catalogue's.
  const body = spec ? (
    <div className="space-y-3">
      {/* The picker draws the control under its own divider; here it opens the panel, so the divider goes. */}
      <div className="[&>div]:mt-0 [&>div]:border-t-0">
      <EffortControl
        modelName={modelName}
        spec={{ ...spec, toggles: undefined }}
        level={shown ?? runsAt ?? spec.default}
        routeLevel={null}
        fast={false}
        pendingApply={false}
        onPick={(next) => onChange(next)}
        onFast={() => undefined}
        compact={mobile}
      />
      </div>
      <button
        type="button"
        onClick={() => {
          onChange(null);
          setOpen(false);
        }}
        disabled={level === null}
        className="inline-flex h-8 items-center rounded-full bg-muted px-3 text-xs font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 [@media(pointer:coarse)]:min-h-11"
      >
        Use the default
      </button>
    </div>
  ) : null;

  const trigger = (
    <button
      type="button"
      disabled={disabled || !choosable}
      aria-label={`Effort for ${modelName}: ${word}${runsAtWord ? `, runs at ${runsAtWord}` : ""}`}
      aria-haspopup="dialog"
      data-effort-button={level ?? "default"}
      onClick={mobile ? () => setOpen(true) : undefined}
      className={cn(
        CHIP_BASE,
        CHIP_NEUTRAL,
        "h-8 gap-1 rounded-full px-3 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60 aria-expanded:bg-accent [@media(pointer:coarse)]:min-h-11",
      )}
    >
      <span className="text-muted-foreground">Effort</span>
      <span className="font-semibold">{word}</span>
      {choosable ? <ChevronDown className="size-3 text-muted-foreground" aria-hidden="true" /> : null}
    </button>
  );

  // The note beside the button for a saved level the model lacks: the level it runs at instead.
  const note = runsAtWord ? (
    <span
      data-effort-clamped
      aria-hidden="true"
      title={`${modelName} cannot think at ${effortName(level ?? "")}; it runs at ${effortName(runsAt ?? "")}.`}
      className="inline-flex items-center gap-1 rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
    >
      <TriangleAlert className="h-3 w-3" aria-hidden="true" />
      runs at {runsAtWord}
    </span>
  ) : null;
  const withNote = (control: ReactNode) =>
    note ? (
      <span className="flex items-center gap-1.5">
        {control}
        {note}
      </span>
    ) : (
      control
    );

  if (!choosable) return withNote(trigger);
  if (mobile) {
    return withNote(
      <>
        {trigger}
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent side="bottom" className="rounded-t-[24px] px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
            <SheetTitle className="text-base">Effort for {modelName}</SheetTitle>
            <SheetDescription className="sr-only">Choose how much thinking this model does on this route.</SheetDescription>
            <div className="mt-3">{body}</div>
          </SheetContent>
        </Sheet>
      </>,
    );
  }
  return withNote(
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent arrow align="end" className="w-80 p-4">
        {body}
      </PopoverContent>
    </Popover>,
  );
}
