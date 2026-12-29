import * as React from "react";
import { Drawer as DrawerPrimitive } from "vaul";

import { cn } from "@/lib/utils";
import { ModalPortalLayer } from "@/components/ui/modal-portal-layer";
import { useBackCloses } from "@/hooks/useBackCloses";

/**
 * The one sheet from the bottom (private-repo/1p/plans/mobile-shell/, section 04, "one sheet"): on a phone every
 * menu, picker and small page that opens over a page is this. It closes on a swipe down, a press outside, Escape and,
 * on a phone, the phone's own Back (`useBackCloses`), and its content clears the home indicator by itself
 * (`DrawerContent`), so no caller names a safe area.
 */
const Drawer = ({
  shouldScaleBackground = true,
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof DrawerPrimitive.Root>) => {
  const [openState, setOpenState] = React.useState(defaultOpen);
  const open = openProp ?? openState;
  const change = React.useCallback(
    (next: boolean) => {
      if (openProp === undefined) setOpenState(next);
      onOpenChange?.(next);
    },
    [openProp, onOpenChange],
  );
  useBackCloses(open, () => change(false));
  return <DrawerPrimitive.Root shouldScaleBackground={shouldScaleBackground} open={open} onOpenChange={change} {...props} />;
};
Drawer.displayName = "Drawer";

const DrawerTrigger = DrawerPrimitive.Trigger;

const DrawerPortal = DrawerPrimitive.Portal;

const DrawerClose = DrawerPrimitive.Close;

const DrawerOverlay = React.forwardRef<
  React.ElementRef<typeof DrawerPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DrawerPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DrawerPrimitive.Overlay
    ref={ref}
    // Lighter than the dialogs' 80 %: a sheet is a picker slid up over the
    // page, not a modal that blanks it (operator, 2026-09-13: "make the
    // overlay less dark, it's way too much ... slide up panel").
    className={cn("pointer-events-auto fixed inset-0 z-0 bg-black/40", className)}
    {...props}
  />
));
DrawerOverlay.displayName = DrawerPrimitive.Overlay.displayName;

/**
 * The sheet's two heights: `content`, a menu or a picker, as tall as what it holds up to 85% of the frame; `full`, a
 * surface that is a small page (Chat settings, a page's assistant), the frame's height less the clock's room. On a
 * phone the layer it opens in is the frame's box (mobile/phone-shell.css), so the percentages are the frame's.
 */
const drawerHeights = {
  content: "mt-24 h-auto max-h-[85%]",
  full: "mt-0 h-[calc(100%-var(--safe-top))]",
} as const;

export type DrawerHeight = keyof typeof drawerHeights;

const DrawerContent = React.forwardRef<
  React.ElementRef<typeof DrawerPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DrawerPrimitive.Content> & { height?: DrawerHeight }
>(({ className, children, height = "content", ...props }, ref) => (
  <DrawerPortal>
    <ModalPortalLayer>
      <DrawerOverlay />
      <DrawerPrimitive.Content
        ref={ref}
        data-sheet-height={height}
        className={cn(
          "pointer-events-auto fixed inset-x-0 bottom-0 z-10 flex flex-col rounded-t-[10px] border bg-background",
          // The same colour once more, square, from below the round corners: on the rounded fill alone the sheet's text
          // goes grey on Windows.
          "isolate before:absolute before:inset-x-0 before:bottom-0 before:top-[10px] before:-z-10 before:bg-inherit before:content-['']",
          drawerHeights[height],
          className,
        )}
        {...props}
      >
        <div className="mx-auto mt-4 h-2 w-[100px] shrink-0 rounded-full bg-muted" />
        {children}
        {/* The home indicator's room, under whatever the sheet holds, so no caller pads for it. */}
        <div aria-hidden data-sheet-foot className="h-safe-bottom shrink-0" />
      </DrawerPrimitive.Content>
    </ModalPortalLayer>
  </DrawerPortal>
));
DrawerContent.displayName = "DrawerContent";

const DrawerHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("grid gap-1.5 p-4 text-center sm:text-left", className)} {...props} />
);
DrawerHeader.displayName = "DrawerHeader";

const DrawerFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("mt-auto flex flex-col gap-2 p-4", className)} {...props} />
);
DrawerFooter.displayName = "DrawerFooter";

const DrawerTitle = React.forwardRef<
  React.ElementRef<typeof DrawerPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DrawerPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DrawerPrimitive.Title
    ref={ref}
    className={cn("text-lg font-semibold leading-none tracking-tight", className)}
    {...props}
  />
));
DrawerTitle.displayName = DrawerPrimitive.Title.displayName;

const DrawerDescription = React.forwardRef<
  React.ElementRef<typeof DrawerPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DrawerPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DrawerPrimitive.Description ref={ref} className={cn("text-sm text-muted-foreground", className)} {...props} />
));
DrawerDescription.displayName = DrawerPrimitive.Description.displayName;

export {
  Drawer,
  DrawerPortal,
  DrawerOverlay,
  DrawerTrigger,
  DrawerClose,
  DrawerContent,
  DrawerHeader,
  DrawerFooter,
  DrawerTitle,
  DrawerDescription,
};
