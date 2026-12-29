import * as SheetPrimitive from "@radix-ui/react-dialog";
import { cva, type VariantProps } from "class-variance-authority";
import { X } from "lucide-react";
import * as React from "react";

import { cn } from "@/lib/utils";
import { ModalPortalLayer } from "@/components/ui/modal-portal-layer";
import { ScrollingWindow } from "@/components/ui/ScrollingWindow";
import { useBackCloses } from "@/hooks/useBackCloses";
import { useIsMobile } from "@/hooks/use-mobile";

/**
 * A sheet from a side or the bottom. On a phone the phone's own Back closes it (`useBackCloses`): the Menu and the
 * person's panel are sheets from the side, and they close on Back the top one first. A sheet from the bottom or a side
 * clears the home indicator by itself (`SheetContent`).
 */
const Sheet = ({ open: openProp, defaultOpen = false, onOpenChange, ...props }: React.ComponentProps<typeof SheetPrimitive.Root>) => {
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
  return <SheetPrimitive.Root open={open} onOpenChange={change} {...props} />;
};

const SheetTrigger = SheetPrimitive.Trigger;

const SheetClose = SheetPrimitive.Close;

const SheetPortal = SheetPrimitive.Portal;

const SheetOverlay = React.forwardRef<
  React.ElementRef<typeof SheetPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof SheetPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <SheetPrimitive.Overlay
    className={cn(
      "pointer-events-auto fixed inset-0 z-0 bg-black/40 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 motion-reduce:data-[state=closed]:animate-none motion-reduce:data-[state=open]:animate-none",
      className,
    )}
    {...props}
    ref={ref}
  />
));
SheetOverlay.displayName = SheetPrimitive.Overlay.displayName;

const sheetVariants = cva(
  "pointer-events-auto fixed z-10 gap-4 bg-background p-6 shadow-lg transition ease-in-out data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:duration-300 data-[state=open]:duration-500 motion-reduce:data-[state=closed]:animate-none motion-reduce:data-[state=open]:animate-none",
  {
    variants: {
      side: {
        top: "inset-x-0 top-0 border-b data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top",
        bottom:
          "inset-x-0 bottom-0 border-t data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom",
        // Side sheets start below the clock's room (--safe-top, 0 where the
        // phone keeps none), so a sheet reaching the top never puts its own
        // close button under the clock (#873).
        left: "top-safe-top bottom-0 left-0 w-3/4 border-r data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left sm:max-w-sm",
        right:
          "top-safe-top bottom-0 right-0 w-3/4  border-l data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right sm:max-w-sm",
      },
    },
    defaultVariants: {
      side: "right",
    },
  },
);

interface SheetContentProps
  extends React.ComponentPropsWithoutRef<typeof SheetPrimitive.Content>,
    VariantProps<typeof sheetVariants> {
  overlayClassName?: string;
  /** The overlay's own inline style: a sheet that leaves part of the screen undimmed sets where the dim starts. */
  overlayStyle?: React.CSSProperties;
  /** The corner close button. A sheet that draws its own close (a header row with one) turns it off. */
  showCloseButton?: boolean;
  /**
   * For a window that scrolls as a whole: its closing cross stays, the rest scrolls under a bar that takes
   * no room. `className` sizes the window and gives it no overflow or padding; `bodyClassName` lays out its inside.
   */
  scrolls?: boolean;
  bodyClassName?: string;
}

const SheetContent = React.forwardRef<React.ElementRef<typeof SheetPrimitive.Content>, SheetContentProps>(
  ({ side = "right", className, children, overlayClassName, overlayStyle, showCloseButton = true, scrolls = false, bodyClassName, ...props }, ref) => {
    const phone = useIsMobile();
    const inside = (
      <>
        {children}
        {phone && side !== "top" ? (
          // The home indicator's room, under whatever the sheet holds, so no caller pads for it. On a phone only:
          // elsewhere it is zero, and in a flex sheet with the base gap it would still add a gap.
          <div aria-hidden data-sheet-foot className="h-safe-bottom shrink-0" />
        ) : null}
      </>
    );
    const close = showCloseButton ? (
      <SheetPrimitive.Close data-sheet-close="" className="absolute right-4 top-4 rounded-lg opacity-70 ring-offset-background transition-opacity data-[state=open]:bg-secondary hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none">
        <X className="h-4 w-4" />
        <span className="sr-only">Close</span>
      </SheetPrimitive.Close>
    ) : null;
    return (
      <SheetPortal>
        <ModalPortalLayer>
          <SheetOverlay className={overlayClassName} style={overlayStyle} />
          <SheetPrimitive.Content ref={ref} className={cn(sheetVariants({ side }), scrolls && "flex flex-col gap-0 overflow-hidden p-0", className)} {...props}>
            {scrolls ? (
              <ScrollingWindow close={close} className={bodyClassName}>
                {inside}
              </ScrollingWindow>
            ) : (
              <>
                {inside}
                {close}
              </>
            )}
          </SheetPrimitive.Content>
        </ModalPortalLayer>
      </SheetPortal>
    );
  },
);
SheetContent.displayName = SheetPrimitive.Content.displayName;

const SheetHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex flex-col space-y-2 text-center sm:text-left", className)} {...props} />
);
SheetHeader.displayName = "SheetHeader";

const SheetFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2", className)} {...props} />
);
SheetFooter.displayName = "SheetFooter";

const SheetTitle = React.forwardRef<
  React.ElementRef<typeof SheetPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof SheetPrimitive.Title>
>(({ className, ...props }, ref) => (
  <SheetPrimitive.Title ref={ref} className={cn("text-lg font-semibold text-foreground", className)} {...props} />
));
SheetTitle.displayName = SheetPrimitive.Title.displayName;

const SheetDescription = React.forwardRef<
  React.ElementRef<typeof SheetPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof SheetPrimitive.Description>
>(({ className, ...props }, ref) => (
  <SheetPrimitive.Description ref={ref} className={cn("text-sm text-muted-foreground", className)} {...props} />
));
SheetDescription.displayName = SheetPrimitive.Description.displayName;

export {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetOverlay,
  SheetPortal,
  SheetTitle,
  SheetTrigger,
};
