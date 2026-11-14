import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { EffortControl } from "@/components/chat/model-picker/EffortControl";
import { CHIP_BASE, CHIP_NEUTRAL } from "@/components/chat/model-picker/pickerStyles";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import { effortName, effortShape } from "@/lib/effort";
import { cn } from "@/lib/utils";
import type { EffortButtonProps } from "./types";

/**
 * A chain row's effort level, as the same control the chat's model picker
 * uses (Frank, 2026-11-14: "the 'effort' dropdown is ugly"). The row shows one
 * quiet button, "Effort Medium" or "Effort Default"; it opens the picker's
 * effort bar (a popover over the row, a bottom sheet on a phone) with a
 * "Use the default" button under it. Choosing applies at once, as it does in
 * the picker. A model with no levels to choose from has no button to press.
 */
export function EffortButton({ modelName, spec, level, onChange, disabled = false }: EffortButtonProps) {
  const [open, setOpen] = useState(false);
  const mobile = useIsMobile();
  const shape = effortShape(spec);
  const choosable = shape === "bar" || shape === "switch";
  const shown = level && spec?.levels.includes(level) ? level : null;
  const word = shown ? (shape === "switch" ? (shown === "off" ? "Off" : "On") : effortName(shown)) : "Default";

  // The picker's own control shows the model's levels and its one level in force; the default is the catalogue's.
  const body = spec ? (
    <div className="space-y-3">
      {/* The picker draws the control under its own divider; here it opens the panel, so the divider goes. */}
      <div className="[&>div]:mt-0 [&>div]:border-t-0">
      <EffortControl
        modelName={modelName}
        spec={{ ...spec, toggles: undefined }}
        level={shown ?? spec.default}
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
        disabled={shown === null}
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
      aria-label={`Effort for ${modelName}: ${word}`}
      aria-haspopup="dialog"
      data-effort-button={shown ?? "default"}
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

  if (!choosable) return trigger;
  if (mobile) {
    return (
      <>
        {trigger}
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent side="bottom" className="rounded-t-[24px] px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
            <SheetTitle className="text-base">Effort for {modelName}</SheetTitle>
            <SheetDescription className="sr-only">Choose how much thinking this model does on this route.</SheetDescription>
            <div className="mt-3">{body}</div>
          </SheetContent>
        </Sheet>
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent arrow align="end" className="w-80 p-4">
        {body}
      </PopoverContent>
    </Popover>
  );
}
