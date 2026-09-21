import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { Loader2, type LucideIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * A control on a row or a form of the Connections page.
 *
 * One component so the page has one size, one busy state and one look for "this
 * ends something". The blocks were written by five lanes and had drifted: some
 * controls were 44 pixels tall on a phone and some were 32, some spun while
 * they worked and some did not, and the red outline was a class string copied
 * six times.
 *
 * Tall on a phone and compact on a desktop, which is the house rule for a
 * touch target (`dev-skills/ui-design`). While busy the icon becomes the
 * spinner in the same slot, so the label does not move.
 */
export const RowAction = forwardRef<
  HTMLButtonElement,
  Omit<ComponentPropsWithoutRef<typeof Button>, "size"> & {
    icon?: LucideIcon;
    busy?: boolean;
    /** Ends something for somebody. Drawn in the destructive tone, and always confirmed first. */
    destructive?: boolean;
    /** The one thing this block is for. Everything else is outlined. */
    primary?: boolean;
  }
>(function RowAction({ icon: Icon, busy = false, destructive = false, primary = false, className, children, ...props }, ref) {
  return (
    <Button
      ref={ref}
      variant={primary ? "default" : "outline"}
      size="sm"
      className={cn(
        "h-11 shrink-0 text-xs sm:h-8",
        destructive && "border-destructive/40 text-destructive hover:bg-destructive/5 hover:text-destructive",
        className,
      )}
      {...props}
    >
      {/* As a link (`asChild`) the child IS the control and must stay the only
          child, so it brings its own icon. */}
      {props.asChild ? (
        children
      ) : (
        <>
          {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : Icon ? <Icon aria-hidden="true" /> : null}
          {children}
        </>
      )}
    </Button>
  );
});
