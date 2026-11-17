import * as React from "react";
import { Loader2, type LucideIcon } from "lucide-react";

import { Button, type ButtonProps } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * The parts both chat lists draw their selection bar from, the sidebar's and Trash's: the count, then the actions as
 * icon buttons. The bar is one line at every width and never makes its page move, so what has to give gives in a fixed
 * order: the actions' labels go first (an icon with a name and a tooltip is enough), then the buttons narrow, and the
 * count never does. "5 selected" always reads in full.
 */

/**
 * A bar with room for its action labels declares itself this container; from 44rem wide its actions show their
 * `text` beside the icon (Trash's row does, as the sidebar's has no room to). Written whole because Tailwind builds
 * only the classes it finds in the source.
 */
export const SELECTION_BAR_CONTAINER = "[container-name:selection-bar] [container-type:inline-size]";
const ROOMY_BUTTON = "[@container_selection-bar_(min-width:44rem)]:w-auto [@container_selection-bar_(min-width:44rem)]:px-2.5";
const ROOMY_TEXT = "hidden [@container_selection-bar_(min-width:44rem)]:inline";

/** "5 selected": one word group that is never cut, wrapped or squeezed; the bar's other parts make the room. */
export function SelectionCount({ count, className }: { count: number; className?: string }) {
  return (
    <span className={cn("shrink-0 whitespace-nowrap tabular-nums", className)} aria-live="polite">
      {count} selected
    </span>
  );
}

export type SelectionActionProps = Omit<ButtonProps, "size" | "variant" | "aria-label" | "children"> & {
  icon: LucideIcon;
  /** The action's name for a screen reader, the count included ("Restore selection (5)"). */
  label: string;
  /** What the button says beside its icon when its bar has room (see SELECTION_BAR_CONTAINER); icon only without. */
  text?: string;
  /** Spins in place of the icon while the action runs. */
  busy?: boolean;
  destructive?: boolean;
};

/**
 * An action of a selection bar: a 32px icon button that narrows before it lets the count shrink, and reaches 44px
 * under a coarse pointer through a pseudo-element, so choosing a chat never makes the bar taller. It carries the
 * name and a tooltip; `text` adds the visible label where there is room.
 */
export const SelectionAction = React.forwardRef<HTMLButtonElement, SelectionActionProps>(
  ({ icon: Icon, label, text, busy = false, destructive = false, className, title, ...props }, ref) => (
    <Button
      ref={ref}
      type="button"
      size="icon"
      variant="ghost"
      aria-label={label}
      title={title ?? label}
      className={cn(
        "relative h-8 w-8 min-w-6 shrink gap-1.5 px-0 text-xs [@media(pointer:coarse)]:before:absolute [@media(pointer:coarse)]:before:-inset-1.5",
        text ? ROOMY_BUTTON : null,
        destructive ? "text-destructive hover:bg-destructive/10 hover:text-destructive" : null,
        className,
      )}
      {...props}
    >
      {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Icon className="h-3.5 w-3.5" />}
      {text ? <span className={ROOMY_TEXT}>{text}</span> : null}
    </Button>
  ),
);
SelectionAction.displayName = "SelectionAction";
