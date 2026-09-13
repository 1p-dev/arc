import * as React from "react";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { Check, ChevronRight, Circle } from "lucide-react";

import { popupCollisionBoundary } from "@/lib/popup-boundary";
import { cn } from "@/lib/utils";

const DropdownMenu = DropdownMenuPrimitive.Root;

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
      "flex cursor-default select-none items-center rounded-lg px-2 py-1.5 text-sm outline-none data-[state=open]:bg-accent focus:bg-accent",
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

/**
 * How far a submenu is drawn back over its parent when it cannot sit beside
 * it, in px: past the parent's inner edge by everything but this much, so a
 * strip of the parent stays visible and the pointer's way back is obvious.
 */
const SUBMENU_PARENT_STRIP_PX = 32;

/**
 * Where a submenu goes, decided before it is shown: beside its parent when
 * the parent's side of the boundary has room for it, and otherwise OVER the
 * parent, pulled back by all but a strip of the parent's width so Radix can
 * pick whichever side then fits.
 *
 * Radix flips a submenu to the roomier side but does not slide it inside
 * the boundary from there (its shift step leaves a submenu where it is, on
 * "partial" and on "always" alike, measured 2026-09-13), so a 288 px picker
 * off a 208 px row menu in the Easy Rider panel's 460 px column hung 91 px
 * past the panel's edge, and on a phone-width site window the same. The
 * operator's rule: a popup never floats off screen; "they should just
 * overlap the menu if needed".
 *
 * The boundary is the panel's column in the panel (lib/popup-boundary.ts)
 * and the viewport elsewhere. The submenu is measured once, on mount, from
 * its trigger's menu: it is a portal child of that menu, so `aria-labelledby`
 * names the trigger and the trigger's menu is the parent.
 */
function useSubmenuOverlap(): [number, (node: HTMLDivElement | null) => void] {
  const [overlap, setOverlap] = React.useState(0);
  // A ref callback rather than an effect: the submenu's element exists only
  // while the submenu is open (Radix mounts it through Presence), which is
  // after this component mounted with its parent menu, so an effect on mount
  // would measure nothing. The callback runs as the element appears, before
  // paint, and again with null as it goes.
  const measure = React.useCallback((el: HTMLDivElement | null) => {
    if (!el) {
      setOverlap(0);
      return;
    }
    const triggerId = el.getAttribute("aria-labelledby");
    const trigger = triggerId ? document.getElementById(triggerId) : null;
    const parent = trigger?.closest<HTMLElement>('[role="menu"]');
    if (!parent) return;
    const bound = popupCollisionBoundary()?.getBoundingClientRect()
      ?? { left: 0, right: window.innerWidth };
    const menu = parent.getBoundingClientRect();
    const room = Math.max(bound.right - menu.right, menu.left - bound.left) - 8;
    setOverlap(el.offsetWidth > room ? -Math.max(0, menu.width - SUBMENU_PARENT_STRIP_PX) : 0);
  }, []);
  return [overlap, measure];
}

const DropdownMenuSubContent = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.SubContent>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent> & { arrow?: boolean }
>(({ className, sideOffset = 2, arrow, children, ...props }, ref) => {
  const [overlap, measure] = useSubmenuOverlap();
  return (
  <DropdownMenuPrimitive.SubContent
    ref={(node) => {
      measure(node);
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    }}
    sideOffset={overlap !== 0 ? overlap : arrow ? 0 : sideOffset}
    arrowPadding={arrow ? 16 : undefined}
    className={cn(
      // z-[60] sits one tier above the project's other z-50 sticky
      // surfaces (sidebar restore overlay, search filter bar) so dropdown
      // panes don't render visually behind them. collisionPadding gives
      // Radix breathing room when the trigger sits near the edge of a
      // scroll container — Zendesk #275 reported sub-menus rendering
      // "underneath the file row" which is the exact symptom of a
      // not-enough-flip-space collision.
      arrow
        ? "z-[60] min-w-[8rem] overflow-visible rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0"
        : "z-[60] min-w-[8rem] overflow-hidden rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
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
        <svg viewBox="0 -2 20 12" className="relative z-10 block !-my-px">
          <polygon points="0,-2 10,10 20,-2" fill="hsl(var(--popover-arrow, var(--popover)))" />
          <polyline points="0,0 10,10 20,0" fill="none" stroke="hsl(var(--border))" strokeWidth="1" strokeLinejoin="round" />
        </svg>
      </DropdownMenuPrimitive.Arrow>
    )}
  </DropdownMenuPrimitive.SubContent>
  );
});
DropdownMenuSubContent.displayName = DropdownMenuPrimitive.SubContent.displayName;

const DropdownMenuContent = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content> & { arrow?: boolean }
>(({ className, sideOffset = 4, arrow, children, ...props }, ref) => (
  <DropdownMenuPrimitive.Portal>
    <DropdownMenuPrimitive.Content
      ref={ref}
      sideOffset={arrow ? 0 : sideOffset}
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
          ? "z-[60] min-w-[8rem] overflow-visible rounded-xl border bg-popover p-1 text-popover-foreground shadow-md data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0"
          : "z-[60] min-w-[8rem] overflow-hidden rounded-xl border bg-popover p-1 text-popover-foreground shadow-md data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
        className,
      )}
      {...props}
    >
      {children}
      {arrow && (
        <DropdownMenuPrimitive.Arrow asChild width={20} height={10}>
          <svg viewBox="0 -2 20 12" className="relative z-10 block !-my-px">
            {/* filled triangle — extends 2px past base to cover content border */}
            <polygon points="0,-2 10,10 20,-2" fill="hsl(var(--popover-arrow, var(--popover)))" />
            {/* only the two angled sides get a border stroke */}
            <polyline points="0,0 10,10 20,0" fill="none" stroke="hsl(var(--border))" strokeWidth="1" strokeLinejoin="round" />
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
      "relative flex cursor-pointer select-none items-center rounded-lg px-2 py-1.5 text-sm outline-none transition-colors data-[disabled]:pointer-events-none data-[disabled]:opacity-50 focus:bg-accent focus:text-accent-foreground",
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
      "relative flex cursor-pointer select-none items-center rounded-lg py-1.5 pl-8 pr-2 text-sm outline-none transition-colors data-[disabled]:pointer-events-none data-[disabled]:opacity-50 focus:bg-accent focus:text-accent-foreground",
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
      "relative flex cursor-default select-none items-center rounded-lg py-1.5 pl-8 pr-2 text-sm outline-none transition-colors data-[disabled]:pointer-events-none data-[disabled]:opacity-50 focus:bg-accent focus:text-accent-foreground",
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
    className={cn("px-2 py-1.5 text-sm font-semibold", inset && "pl-8", className)}
    {...props}
  />
));
DropdownMenuLabel.displayName = DropdownMenuPrimitive.Label.displayName;

const DropdownMenuSeparator = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <DropdownMenuPrimitive.Separator ref={ref} className={cn("-mx-1 my-1 h-px bg-muted", className)} {...props} />
));
DropdownMenuSeparator.displayName = DropdownMenuPrimitive.Separator.displayName;

const DropdownMenuShortcut = ({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) => {
  return <span className={cn("ml-auto text-xs tracking-widest opacity-60", className)} {...props} />;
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
