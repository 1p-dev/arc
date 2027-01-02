import * as React from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";

import { useExclusiveHoverHelp } from "@/components/ui/fresh-hover-intent";
import { cn } from "@/lib/utils";

const TooltipProvider = TooltipPrimitive.Provider;

/**
 * Typing puts tooltips away (Frank, 26 Nov 2026: "whenever i press a key in the input area, any tooltips open ...
 * should GO AWAY immediately"). A key pressed anywhere while a tooltip is open, or while the pointer rests on its
 * trigger with the tooltip still on its way, hides it at once; it stays hidden until the pointer leaves its trigger
 * (or the trigger loses focus), and a hover after that shows it again as ever. Only tooltips open or hovered at the
 * key are put away, so a tooltip that keyboard focus brings up on another control still shows.
 *
 * Radix is never refused or overruled: its open state stays its own, and only the content is not drawn. A refused or
 * forced-closed open leaves the provider believing a card is up, which switches the hover delay off for the next
 * hover (ComposerActionTooltip records the same trap).
 */
type TooltipDismissal = {
  dismissed: boolean;
  hovering: (on: boolean) => void;
  release: () => void;
};
const TooltipDismissalContext = React.createContext<TooltipDismissal | null>(null);

function Tooltip({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Root>) {
  const exclusiveHelp = useExclusiveHoverHelp();
  const helpId = React.useId();
  const [groupOpen, setGroupOpen] = React.useState(defaultOpen ?? false);
  // What Radix holds, as far as this wrapper hears of it, for an uncontrolled tooltip outside a help group.
  const [heardOpen, setHeardOpen] = React.useState(defaultOpen ?? false);
  const [dismissed, setDismissed] = React.useState(false);
  const [hovered, setHovered] = React.useState(false);
  const radixOpen = open ?? (exclusiveHelp ? groupOpen : heardOpen);

  const closeForGroup = React.useCallback(() => {
    exclusiveHelp?.deactivate(helpId);
    setGroupOpen(false);
    onOpenChange?.(false);
  }, [exclusiveHelp, helpId, onOpenChange]);

  const handleOpenChange = React.useCallback((nextOpen: boolean) => {
    if (nextOpen) exclusiveHelp?.activate(helpId, closeForGroup);
    else exclusiveHelp?.deactivate(helpId);
    setGroupOpen(nextOpen);
    onOpenChange?.(nextOpen);
  }, [closeForGroup, exclusiveHelp, helpId, onOpenChange]);

  const handlePlainOpenChange = React.useCallback((nextOpen: boolean) => {
    setHeardOpen(nextOpen);
    onOpenChange?.(nextOpen);
  }, [onOpenChange]);

  // Closed by Radix (the pointer left, focus went, Escape): the next open shows again.
  React.useEffect(() => {
    if (!radixOpen) setDismissed(false);
  }, [radixOpen]);

  React.useEffect(() => {
    if (dismissed || !(radixOpen || hovered)) return;
    // Escape on an open tooltip is Radix's: it closes the tooltip, the topmost layer, and nothing under it. Put away
    // here instead, the content left the page before Radix's own Escape listener ran (a real key flushes React between
    // listeners), so a dialog under it took the same press and closed too (org-chart-full-page.spec.ts, 26 Nov 2026).
    const putAway = (event: KeyboardEvent) => {
      if (event.key === "Escape" && radixOpen) return;
      setDismissed(true);
    };
    window.addEventListener("keydown", putAway, true);
    return () => window.removeEventListener("keydown", putAway, true);
  }, [dismissed, hovered, radixOpen]);

  const dismissal = React.useMemo<TooltipDismissal>(
    () => ({
      dismissed,
      hovering: setHovered,
      release: () => setDismissed(false),
    }),
    [dismissed],
  );

  React.useLayoutEffect(() => {
    if (!exclusiveHelp || !(open ?? groupOpen)) return;
    exclusiveHelp.activate(helpId, closeForGroup);
    return () => exclusiveHelp.deactivate(helpId);
  }, [closeForGroup, exclusiveHelp, groupOpen, helpId, open]);

  return (
    <TooltipDismissalContext.Provider value={dismissal}>
      <TooltipPrimitive.Root
        {...props}
        open={exclusiveHelp ? (open ?? groupOpen) : open}
        defaultOpen={exclusiveHelp ? undefined : defaultOpen}
        onOpenChange={exclusiveHelp ? handleOpenChange : handlePlainOpenChange}
      />
    </TooltipDismissalContext.Provider>
  );
}

/** The trigger, telling its tooltip when the pointer rests on it and when it leaves (see TooltipDismissal). */
const TooltipTrigger = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger>
>(({ onPointerEnter, onPointerLeave, onBlur, ...props }, ref) => {
  const dismissal = React.useContext(TooltipDismissalContext);
  return (
    <TooltipPrimitive.Trigger
      ref={ref}
      onPointerEnter={(event) => {
        onPointerEnter?.(event);
        dismissal?.hovering(true);
      }}
      onPointerLeave={(event) => {
        onPointerLeave?.(event);
        dismissal?.hovering(false);
        dismissal?.release();
      }}
      onBlur={(event) => {
        onBlur?.(event);
        dismissal?.release();
      }}
      {...props}
    />
  );
});
TooltipTrigger.displayName = TooltipPrimitive.Trigger.displayName;

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content> & { arrow?: boolean; compact?: boolean }
>(({ className, sideOffset, arrowPadding, arrow, compact, children, ...props }, ref) => {
  const dismissal = React.useContext(TooltipDismissalContext);
  // Put away by a key press: not drawn, while Radix still holds the tooltip open (see TooltipDismissal).
  if (dismissal?.dismissed) return null;
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        ref={ref}
        sideOffset={sideOffset ?? (arrow ? 0 : 4)}
        arrowPadding={arrowPadding ?? (arrow ? (compact ? 6 : 16) : undefined)}
        collisionPadding={8}
        className={cn(
          compact
            ? "z-[60] inline-flex items-center rounded-lg border bg-popover px-2.5 text-[13px] font-medium leading-none text-popover-foreground shadow-md"
            : "z-[60] rounded-xl border bg-popover px-3 py-1.5 text-sm text-popover-foreground shadow-md data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
          arrow
            ? "overflow-visible"
            : compact
              ? "overflow-hidden"
              : "overflow-hidden data-[state=open]:zoom-in-95 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
          className,
        )}
        {...props}
      >
        {children}
        {arrow && (compact ? (
          <TooltipPrimitive.Arrow asChild width={12} height={7}>
            <svg data-popup-arrow viewBox="0 -1 12 7" className="relative z-10 block !-mt-px">
              <polygon points="0,-1 6,6 12,-1" fill="hsl(var(--popover-arrow, var(--popover)))" />
              <polyline
                points="0,0 6,6 12,0"
                fill="none"
                stroke="var(--popover-arrow-edge, hsl(var(--border)))"
                strokeWidth="1"
                strokeLinejoin="round"
              />
            </svg>
          </TooltipPrimitive.Arrow>
        ) : (
          <TooltipPrimitive.Arrow asChild width={20} height={10}>
            <svg viewBox="0 -2 20 12" className="relative z-10 block !-my-px">
              <polygon points="0,-2 10,10 20,-2" fill="hsl(var(--popover-arrow, var(--popover)))" />
              <polyline
                points="0,0 10,10 20,0"
                fill="none"
                stroke="hsl(var(--border))"
                strokeWidth="1"
                strokeLinejoin="round"
              />
            </svg>
          </TooltipPrimitive.Arrow>
        ))}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
});
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
