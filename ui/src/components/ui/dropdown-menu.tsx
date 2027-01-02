import * as React from "react";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { Check, ChevronRight, Circle } from "lucide-react";

import { POPUP_ARROW_EDGE } from "@/components/ui/popover";
import { useHoldModal } from "@/lib/modal-open";
import { popupCollisionBoundary } from "@/lib/popup-boundary";
import { cn } from "@/lib/utils";

/**
 * A menu item's keyboard focus: the global ring (`:focus-visible` in
 * index.css, a solid 2px --focus-ring) drawn 2px inside the item, over the
 * --accent fill. The fill was the only cue, and --accent on --popover is
 * 1.2:1 in light and 1.0:1 in dark, so the focused item could not be seen;
 * the ring is 3.7:1 and 4.1:1 on that fill (test/focus-ring-contrast.test.ts).
 * A pointer's hover focuses an item too and shows only the fill, as
 * :focus-visible stays off for it. Shared with the context menu.
 */
export const MENU_ITEM_FOCUS = "focus-visible:outline-offset-[-2px]";

const DropdownMenuOpenContext = React.createContext<{ open: boolean; modal: boolean } | null>(null);

/**
 * Tracks open and modal state alongside Radix so modal `DropdownMenuContent` holds the modal-open signal while open
 * (releasing it the instant `open` turns false, matching `Popover`), while non-modal hover menus (`modal={false}`)
 * leave typing and focus untouched.
 */
function DropdownMenu({
  open: openProp,
  defaultOpen = false,
  modal = true,
  onOpenChange,
  ...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const open = openProp !== undefined ? openProp : uncontrolledOpen;
  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (openProp === undefined) setUncontrolledOpen(nextOpen);
      onOpenChange?.(nextOpen);
    },
    [openProp, onOpenChange],
  );
  const ctx = React.useMemo(() => ({ open, modal }), [open, modal]);
  return (
    <DropdownMenuOpenContext.Provider value={ctx}>
      <DropdownMenuPrimitive.Root
        {...props}
        open={openProp}
        defaultOpen={defaultOpen}
        modal={modal}
        onOpenChange={handleOpenChange}
      />
    </DropdownMenuOpenContext.Provider>
  );
}

function DropdownMenuModalHold() {
  const ctx = React.useContext(DropdownMenuOpenContext);
  useHoldModal(ctx ? ctx.open && ctx.modal : false);
  return null;
}

const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;

const DropdownMenuGroup = DropdownMenuPrimitive.Group;

const DropdownMenuPortal = DropdownMenuPrimitive.Portal;

const DropdownMenuSub = DropdownMenuPrimitive.Sub;

const DropdownMenuRadioGroup = DropdownMenuPrimitive.RadioGroup;

const DropdownMenuSubTrigger = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger> & {
    inset?: boolean;
  }
>(({ className, inset, children, ...props }, ref) => (
  <DropdownMenuPrimitive.SubTrigger
    ref={ref}
    className={cn(
      `flex cursor-pointer select-none items-center min-h-8 rounded-[9px] px-2 py-1.5 text-sm tracking-normal ${MENU_ITEM_FOCUS} data-[disabled]:pointer-events-none data-[disabled]:text-muted-foreground data-[state=open]:bg-accent focus:bg-accent`,
      inset && "pl-8",
      className,
    )}
    {...props}
  >
    {children}
    <ChevronRight className="ml-auto h-4 w-4" />
  </DropdownMenuPrimitive.SubTrigger>
));
DropdownMenuSubTrigger.displayName = DropdownMenuPrimitive.SubTrigger.displayName;

const DropdownMenuSubContent = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.SubContent>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent> & { arrow?: boolean }
>(({ className, sideOffset = 2, arrow, children, ...props }, ref) => (
  <DropdownMenuPrimitive.SubContent
    ref={ref}
    sideOffset={arrow ? 0 : sideOffset}
    arrowPadding={arrow ? 16 : undefined}
    className={cn(
      // z-[60] sits one tier above the project's other z-50 sticky
      // surfaces (sidebar restore overlay, search filter bar) so dropdown
      // panes don't render visually behind them. collisionPadding gives
      // Radix breathing room when the trigger sits near the edge of a
      // scroll container; without it a sub-menu can render underneath the
      // file row (a not-enough-flip-space collision).
      arrow
        ? "z-[60] min-w-[8rem] overflow-visible rounded-[14px] border-0 bg-popover p-1.5 text-popover-foreground shadow-floating data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0"
        : "z-[60] min-w-[8rem] overflow-hidden rounded-[14px] border-0 bg-popover p-1.5 text-popover-foreground shadow-floating data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
      className,
    )}
    collisionPadding={8}
    // The side panel's column, where that is what this document is
    // (lib/popup-boundary.ts); Radix's own default elsewhere.
    collisionBoundary={popupCollisionBoundary() ?? undefined}
    {...props}
  >
    {children}
    {arrow && (
      <DropdownMenuPrimitive.Arrow asChild width={20} height={10}>
        <svg data-popup-arrow viewBox="0 -2 20 12" className="relative z-10 block !-my-px">
          <polygon points="0,-2 10,10 20,-2" fill="hsl(var(--popover-arrow, var(--popover)))" />
          <polyline points="0,0 10,10 20,0" fill="none" stroke={POPUP_ARROW_EDGE} strokeWidth="1" strokeLinejoin="round" />
        </svg>
      </DropdownMenuPrimitive.Arrow>
    )}
  </DropdownMenuPrimitive.SubContent>
));
DropdownMenuSubContent.displayName = DropdownMenuPrimitive.SubContent.displayName;

const DropdownMenuContent = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content> & { arrow?: boolean }
>(({ className, sideOffset, arrow, children, ...props }, ref) => (
  <DropdownMenuPrimitive.Portal>
    <DropdownMenuPrimitive.Content
      ref={ref}
      // With an arrow the content sits flush against the trigger by default so
      // the nub bridges the gap. A caller that passes its own offset gets it
      // either way, as PopoverContent does: the status corner's menu hangs its
      // nub 8px below the floating row (private-repo/1p/plans/ui-shell/ B45).
      sideOffset={sideOffset ?? (arrow ? 0 : 4)}
      arrowPadding={arrow ? 40 : undefined}
      // collisionPadding=8 lets Radix flip the menu above the trigger
      // when it would otherwise land off-screen past a scroll-container
      // bottom edge. avoidCollisions is on by default but we set it
      // explicitly so future-us doesn't accidentally remove the flip.
      collisionPadding={8}
      avoidCollisions
      collisionBoundary={popupCollisionBoundary() ?? undefined}
      className={cn(
        // z-[60] for the same reason SubContent uses it — beats every
        // other z-50 element on the page (sticky filter bars, the
        // ReconnectingBanner overlay) so portal'd menus aren't visually
        // covered.
        arrow
          ? "z-[60] min-w-[8rem] overflow-visible rounded-[14px] border-0 bg-popover p-1.5 text-popover-foreground shadow-floating data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0"
          : "z-[60] min-w-[8rem] overflow-hidden rounded-[14px] border-0 bg-popover p-1.5 text-popover-foreground shadow-floating data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
        className,
      )}
      {...props}
    >
      {!props.forceMount ? <DropdownMenuModalHold /> : null}
      {children}
      {arrow && (
        <DropdownMenuPrimitive.Arrow asChild width={20} height={10}>
          <svg data-popup-arrow viewBox="0 -2 20 12" className="relative z-10 block !-my-px">
            {/* filled triangle — extends 2px past base to cover the panel's edge */}
            <polygon points="0,-2 10,10 20,-2" fill="hsl(var(--popover-arrow, var(--popover)))" />
            {/* only the two angled sides get an edge, in the tone the floating
                shadow gives the panel's own edge (popover.tsx) */}
            <polyline points="0,0 10,10 20,0" fill="none" stroke={POPUP_ARROW_EDGE} strokeWidth="1" strokeLinejoin="round" />
          </svg>
        </DropdownMenuPrimitive.Arrow>
      )}
    </DropdownMenuPrimitive.Content>
  </DropdownMenuPrimitive.Portal>
));
DropdownMenuContent.displayName = DropdownMenuPrimitive.Content.displayName;

const DropdownMenuItem = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item> & {
    inset?: boolean;
  }
>(({ className, inset, ...props }, ref) => (
  <DropdownMenuPrimitive.Item
    ref={ref}
    className={cn(
      `relative flex cursor-pointer select-none items-center min-h-8 rounded-[9px] px-2 py-1.5 text-sm tracking-normal ${MENU_ITEM_FOCUS} transition-colors data-[disabled]:pointer-events-none data-[disabled]:text-muted-foreground focus:bg-accent focus:text-accent-foreground`,
      inset && "pl-8",
      className,
    )}
    {...props}
  />
));
DropdownMenuItem.displayName = DropdownMenuPrimitive.Item.displayName;

const DropdownMenuCheckboxItem = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.CheckboxItem>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.CheckboxItem>
>(({ className, children, checked, ...props }, ref) => (
  <DropdownMenuPrimitive.CheckboxItem
    ref={ref}
    className={cn(
      `relative flex cursor-pointer select-none items-center min-h-8 rounded-[9px] py-1.5 pl-8 pr-2 text-sm tracking-normal ${MENU_ITEM_FOCUS} transition-colors data-[disabled]:pointer-events-none data-[disabled]:text-muted-foreground focus:bg-accent focus:text-accent-foreground`,
      className,
    )}
    checked={checked}
    {...props}
  >
    <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
      <DropdownMenuPrimitive.ItemIndicator>
        <Check className="h-4 w-4" />
      </DropdownMenuPrimitive.ItemIndicator>
    </span>
    {children}
  </DropdownMenuPrimitive.CheckboxItem>
));
DropdownMenuCheckboxItem.displayName = DropdownMenuPrimitive.CheckboxItem.displayName;

const DropdownMenuRadioItem = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.RadioItem>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem>
>(({ className, children, ...props }, ref) => (
  <DropdownMenuPrimitive.RadioItem
    ref={ref}
    className={cn(
      `relative flex cursor-pointer select-none items-center min-h-8 rounded-[9px] py-1.5 pl-8 pr-2 text-sm tracking-normal ${MENU_ITEM_FOCUS} transition-colors data-[disabled]:pointer-events-none data-[disabled]:text-muted-foreground focus:bg-accent focus:text-accent-foreground`,
      className,
    )}
    {...props}
  >
    <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
      <DropdownMenuPrimitive.ItemIndicator>
        <Circle className="h-2 w-2 fill-current" />
      </DropdownMenuPrimitive.ItemIndicator>
    </span>
    {children}
  </DropdownMenuPrimitive.RadioItem>
));
DropdownMenuRadioItem.displayName = DropdownMenuPrimitive.RadioItem.displayName;

const DropdownMenuLabel = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label> & {
    inset?: boolean;
  }
>(({ className, inset, ...props }, ref) => (
  <DropdownMenuPrimitive.Label
    ref={ref}
    className={cn("px-2 pb-1 pt-2 text-[11px] font-normal tracking-[0.02em] text-muted-foreground", inset && "pl-8", className)}
    {...props}
  />
));
DropdownMenuLabel.displayName = DropdownMenuPrimitive.Label.displayName;

const DropdownMenuSeparator = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <DropdownMenuPrimitive.Separator ref={ref} className={cn("mx-1.5 my-1 h-px bg-input", className)} {...props} />
));
DropdownMenuSeparator.displayName = DropdownMenuPrimitive.Separator.displayName;

const DropdownMenuShortcut = ({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) => {
  return <span className={cn("ml-auto text-xs tracking-widest text-muted-foreground", className)} {...props} />;
};
DropdownMenuShortcut.displayName = "DropdownMenuShortcut";

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuGroup,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuRadioGroup,
};
