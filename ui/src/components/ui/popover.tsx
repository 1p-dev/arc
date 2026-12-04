import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";

import { useHoldModal } from "@/lib/modal-open";
import { popupCollisionBoundary } from "@/lib/popup-boundary";
import { cn } from "@/lib/utils";

const PopoverOpenContext = React.createContext<boolean | null>(null);

/**
 * Tracks open state alongside Radix so `PopoverContent` can release the modal-open signal the instant `open` turns
 * false, without waiting for the exit animation to unmount the portal.
 */
function Popover({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const open = openProp !== undefined ? openProp : uncontrolledOpen;
  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (openProp === undefined) setUncontrolledOpen(nextOpen);
      onOpenChange?.(nextOpen);
    },
    [openProp, onOpenChange],
  );
  return (
    <PopoverOpenContext.Provider value={open}>
      <PopoverPrimitive.Root {...props} open={openProp} defaultOpen={defaultOpen} onOpenChange={handleOpenChange} />
    </PopoverOpenContext.Provider>
  );
}

function PopoverModalHold() {
  const open = React.useContext(PopoverOpenContext);
  useHoldModal(open ?? true);
  return null;
}

const PopoverAnchor = PopoverPrimitive.Anchor;

const PopoverTrigger = PopoverPrimitive.Trigger;

/**
 * The nub's two angled sides, in the tone the floating shadow gives a popup's
 * own edge (private-repo/1p/plans/ui-shell/ B36, B45): popups have no border, so the old
 * --border line drew an outline the panel lacks, and in the dark theme it was
 * darker than the panel itself. The text colour at 10% is the dark theme's
 * white hairline ring (rgb 255 / 0.1 in --shadow-floating) and, in the light
 * theme, about the darkening the shadow leaves at the panel's edge.
 */
export const POPUP_ARROW_EDGE = "hsl(var(--foreground) / 0.1)";

const PopoverContent = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content> & { arrow?: boolean; holdFocus?: boolean }
>(({ className, align = "center", sideOffset, arrow, holdFocus = true, children, ...props }, ref) => (
  <PopoverPrimitive.Portal>
    <PopoverPrimitive.Content
      ref={ref}
      align={align}
      // With an arrow the content sits flush against the trigger by default so
      // the nub bridges the gap (mirrors DropdownMenuContent). A caller that
      // passes its own offset gets it either way -- the header dropdowns need
      // one to land on the bar's bottom edge rather than inside it.
      sideOffset={sideOffset ?? (arrow ? 0 : 4)}
      arrowPadding={arrow ? 16 : undefined}
      // The side panel's column, where that is what this document is
      // (lib/popup-boundary.ts); Radix's own default elsewhere.
      collisionBoundary={popupCollisionBoundary() ?? undefined}
      className={cn(
        "z-50 w-72 rounded-[14px] border-0 bg-popover p-4 text-popover-foreground shadow-floating outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
        className,
      )}
      {...props}
    >
      {/* Interactive popovers hold the modal-open signal while open so the chat composer's run-start / scroll-to-bottom autofocus cannot steal focus and snap the popover shut, and Escape closes the popover instead of cancelling a running chat. Passive hover popovers opt out with holdFocus={false}. */}
      {holdFocus && !props.forceMount ? <PopoverModalHold /> : null}
      {children}
      {arrow && (
        <PopoverPrimitive.Arrow asChild width={20} height={10}>
          {/* Fill is overridable per popover (`--popover-arrow`): a nub that
              points out of a dark pressed trigger should be that dark colour,
              not the panel's. Portalled content cannot inherit a scope class
              from the header, so the variable travels on the content itself. */}
          <svg data-popup-arrow viewBox="0 -2 20 12" className="relative z-10 block !-my-px">
            <polygon points="0,-2 10,10 20,-2" fill="hsl(var(--popover-arrow, var(--popover)))" />
            <polyline
              points="0,0 10,10 20,0"
              fill="none"
              stroke={POPUP_ARROW_EDGE}
              strokeWidth="1"
              strokeLinejoin="round"
            />
          </svg>
        </PopoverPrimitive.Arrow>
      )}
    </PopoverPrimitive.Content>
  </PopoverPrimitive.Portal>
));
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

export { Popover, PopoverAnchor, PopoverTrigger, PopoverContent };
