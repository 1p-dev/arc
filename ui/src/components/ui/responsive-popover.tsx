import type { ComponentPropsWithoutRef, ReactElement, ReactNode } from "react";

import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle, DrawerTrigger, type DrawerHeight } from "@/components/ui/drawer";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";

/** Where the content is drawn: a popover under its trigger on a desktop, the sheet from the bottom on a phone. */
export type ResponsiveSurface = "popover" | "sheet";

export interface ResponsivePopoverProps {
  /** Controlled, or left out for the surface to hold its own. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The trigger, rendered `asChild`, so it is the same button at every width. */
  trigger: ReactElement;
  /** Wraps the trigger once it is the popover's or the sheet's (a Tooltip around it, an anchor row). */
  wrapTrigger?: (trigger: ReactElement) => ReactNode;
  /** The sheet's title on a phone: shown as its heading, or read to a screen reader alone with `titleHidden`. */
  title: string;
  /** A picker whose first row says what it is needs no heading. */
  titleHidden?: boolean;
  /** Read to a screen reader on a phone. */
  description?: string;
  /** The desktop popover's own props: side, align, offset, the nub, its className. */
  popover?: Omit<ComponentPropsWithoutRef<typeof PopoverContent>, "children"> & { [data: `data-${string}`]: string | undefined };
  /** The sheet's className on a phone. */
  sheetClassName?: string;
  /** The sheet's height on a phone (`content` unless a small page). */
  height?: DrawerHeight;
  /** Runs when either surface closes and is about to return focus to the trigger. */
  onCloseAutoFocus?: ComponentPropsWithoutRef<typeof PopoverContent>["onCloseAutoFocus"];
  /** What it holds, written once; a function is told which surface it is drawn in, to size its list to it. */
  children: ReactNode | ((surface: ResponsiveSurface) => ReactNode);
}

/**
 * One menu or picker, written once, shown as a popover on a desktop and as the one sheet on a phone
 * (private-repo/1p/plans/mobile-shell/, section 04, "one sheet"): nothing but a sheet opens over a page at phone
 * width. The sheet keeps the home indicator's room and closes on a swipe down, a press outside, Escape and the phone's
 * Back by itself (`Drawer`); focus returns to the trigger on both surfaces. A row's actions use `RowActionsMenu`,
 * which does the same for a menu of actions.
 */
export function ResponsivePopover({
  open,
  onOpenChange,
  trigger,
  wrapTrigger = (node) => node,
  title,
  titleHidden = false,
  description,
  popover,
  sheetClassName,
  height,
  onCloseAutoFocus,
  children,
}: ResponsivePopoverProps) {
  const phone = useIsMobile();
  const surface: ResponsiveSurface = phone ? "sheet" : "popover";
  const body = typeof children === "function" ? children(surface) : children;
  const closeAutoFocus = onCloseAutoFocus ?? popover?.onCloseAutoFocus;

  if (phone) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        {wrapTrigger(<DrawerTrigger asChild>{trigger}</DrawerTrigger>)}
        <DrawerContent
          data-responsive-sheet
          height={height}
          className={sheetClassName}
          onCloseAutoFocus={closeAutoFocus}
          {...(description ? {} : { "aria-describedby": undefined })}
        >
          <DrawerHeader className={titleHidden ? "sr-only" : "pb-2 text-left"}>
            <DrawerTitle>{title}</DrawerTitle>
            {description ? <DrawerDescription className="sr-only">{description}</DrawerDescription> : null}
          </DrawerHeader>
          {/* The content's own list scrolls inside the sheet's remaining height, so there is one scroll. */}
          <div className="flex min-h-0 flex-1 flex-col">{body}</div>
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      {wrapTrigger(<PopoverTrigger asChild>{trigger}</PopoverTrigger>)}
      <PopoverContent {...popover} onCloseAutoFocus={closeAutoFocus} className={cn(popover?.className)}>
        {body}
      </PopoverContent>
    </Popover>
  );
}
