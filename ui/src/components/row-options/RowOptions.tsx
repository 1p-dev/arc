import type { ReactNode } from "react";
import { Loader2, SlidersHorizontal, type LucideIcon } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

/**
 * A row's options as the Accounts page draws them: one round trigger with the
 * sliders glyph (its own glyph, because the grip's menu is the one that moves
 * the row), opening a panel of tiles, each a big icon over a short label. The
 * Accounts rows and the kind pages' model rows share it (Frank, 2026-11-15:
 * "an options dropdown like have on accounts").
 */

/**
 * One tile: a big icon over a short label, in the panel's grid. The longer
 * explanation rides the native title tooltip rather than taking grid space. A
 * loading state swaps the icon for a spinner rather than adding a second
 * control.
 */
export function RowOptionTile({
  icon: Icon,
  title,
  description,
  onClick,
  tone = "default",
  disabled,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  onClick: () => void;
  tone?: "default" | "primary" | "destructive";
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={title}
      title={description}
      className="flex flex-col items-center gap-1.5 rounded-xl px-1.5 py-3 text-center transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
    >
      <span
        className={cn(
          "flex h-10 w-10 shrink-0 items-center justify-center rounded-full",
          tone === "primary" && "bg-[color-mix(in_srgb,hsl(var(--primary))_12%,hsl(var(--card)))] text-primary",
          tone === "destructive" && "bg-[color-mix(in_srgb,hsl(var(--destructive))_10%,hsl(var(--card)))] text-destructive",
          tone === "default" && "bg-muted text-muted-foreground",
        )}
      >
        {disabled ? <Loader2 className="h-[18px] w-[18px] animate-spin" /> : <Icon className="h-[18px] w-[18px]" />}
      </span>
      <span className="block text-[11px] font-medium leading-tight text-foreground">{title}</span>
    </button>
  );
}

/** The round trigger, 32px drawn and 44px wherever the pointer is coarse; it keeps its open look while the panel is open. */
export const ROW_OPTIONS_TRIGGER =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 aria-expanded:bg-accent aria-expanded:text-foreground [@media(pointer:coarse)]:size-11";

/** The trigger and its panel of tiles (`RowOptionTile`), two to a line. The page holds whether it is open. */
export function RowOptionsButton({
  label,
  title,
  open,
  onOpenChange,
  disabled,
  children,
}: {
  /** Names the trigger for assistive technology ("Options: gpt-image-2"). */
  label: string;
  /** The trigger's tooltip: what the options are. */
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button type="button" className={ROW_OPTIONS_TRIGGER} aria-label={label} title={title} disabled={disabled}>
          <SlidersHorizontal className="size-4" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" arrow className="w-60 max-w-[calc(100vw-2rem)] p-2">
        <div role="group" aria-label={label} className="grid grid-cols-2 gap-0.5">
          {children}
        </div>
      </PopoverContent>
    </Popover>
  );
}
