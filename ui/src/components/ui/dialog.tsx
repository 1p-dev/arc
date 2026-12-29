import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";

import { cn } from "@/lib/utils";
import { ModalPortalLayer } from "@/components/ui/modal-portal-layer";
import { ScrollingWindow } from "@/components/ui/ScrollingWindow";

const Dialog = DialogPrimitive.Root;

const DialogTrigger = DialogPrimitive.Trigger;

const DialogPortal = DialogPrimitive.Portal;

const DialogClose = DialogPrimitive.Close;

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "pointer-events-auto fixed inset-0 z-0 bg-black/40 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:pointer-events-none",
      className,
    )}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    /** The corner close button. A dialog that draws its own close (a header row with one) turns it off. */
    showCloseButton?: boolean;
    /**
     * The phone's room, for a dialog that reaches the screen's edges on a phone (private-repo/1p/plans/
     * mobile-shell/, section 02, "where it applies"): `screen`, a dialog that fills the screen, keeps the clock's room
     * above its content and the home indicator's under it; `foot`, a sheet that stands under the top row, the home
     * indicator's alone. The dialog then holds the room, and its content names no safe area.
     */
    safeArea?: "screen" | "foot";
    /** The home indicator's strip's own tone, where the dialog's last row is not the dialog's ground (a raised bar). */
    footClassName?: string;
    /**
     * For a window that scrolls as a whole: its closing cross stays, the rest scrolls under a bar that takes
     * no room. `className` sizes the window and gives it no overflow or padding; `bodyClassName` lays out its inside.
     */
    scrolls?: boolean;
    bodyClassName?: string;
  }
>(({ className, children, showCloseButton = true, safeArea, footClassName, scrolls = false, bodyClassName, ...props }, ref) => {
  const inside = (
    <>
      {children}
      {safeArea ? <div aria-hidden data-dialog-foot className={cn("h-safe-bottom shrink-0", footClassName)} /> : null}
    </>
  );
  const close = showCloseButton ? (
    <DialogPrimitive.Close className="absolute right-4 top-4 rounded-lg opacity-70 ring-offset-background transition-opacity data-[state=open]:bg-accent data-[state=open]:text-muted-foreground hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none">
      <X className="h-4 w-4" />
      <span className="sr-only">Close</span>
    </DialogPrimitive.Close>
  ) : null;
  return (
    <DialogPortal>
      <ModalPortalLayer>
        <DialogOverlay />
        <DialogPrimitive.Content
          ref={ref}
          className={cn(
            "pointer-events-auto fixed left-[50%] top-[50%] z-10 grid w-full max-w-lg translate-x-[-50%] translate-y-[-50%] gap-4 border bg-background p-6 shadow-lg duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:slide-out-to-left-1/2 data-[state=closed]:slide-out-to-top-[48%] data-[state=open]:slide-in-from-left-1/2 data-[state=open]:slide-in-from-top-[48%] data-[state=closed]:pointer-events-none sm:rounded-lg",
            scrolls && "flex flex-col gap-0 overflow-hidden p-0",
            className,
            safeArea === "screen" && "pt-safe-top",
          )}
          {...props}
        >
          {scrolls ? (
            <ScrollingWindow close={close} className={cn("grid content-start gap-4", bodyClassName)}>
              {inside}
            </ScrollingWindow>
          ) : (
            <>
              {inside}
              {close}
            </>
          )}
        </DialogPrimitive.Content>
      </ModalPortalLayer>
    </DialogPortal>
  );
});
DialogContent.displayName = DialogPrimitive.Content.displayName;

const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex flex-col space-y-1.5 text-center sm:text-left", className)} {...props} />
);
DialogHeader.displayName = "DialogHeader";

const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2", className)} {...props} />
);
DialogFooter.displayName = "DialogFooter";

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn("text-lg font-semibold leading-none tracking-tight", className)}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description ref={ref} className={cn("text-sm text-muted-foreground", className)} {...props} />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogClose,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
};
