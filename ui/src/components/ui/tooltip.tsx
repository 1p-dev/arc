import * as React from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";

import { useExclusiveHoverHelp } from "@/components/ui/fresh-hover-intent";
import { cn } from "@/lib/utils";

const TooltipProvider = TooltipPrimitive.Provider;

function Tooltip({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Root>) {
  const exclusiveHelp = useExclusiveHoverHelp();
  const helpId = React.useId();
  const [groupOpen, setGroupOpen] = React.useState(defaultOpen ?? false);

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

  React.useLayoutEffect(() => {
    if (!exclusiveHelp || !(open ?? groupOpen)) return;
    exclusiveHelp.activate(helpId, closeForGroup);
    return () => exclusiveHelp.deactivate(helpId);
  }, [closeForGroup, exclusiveHelp, groupOpen, helpId, open]);

  return (
    <TooltipPrimitive.Root
      {...props}
      open={exclusiveHelp ? (open ?? groupOpen) : open}
      defaultOpen={exclusiveHelp ? undefined : defaultOpen}
      onOpenChange={exclusiveHelp ? handleOpenChange : onOpenChange}
    />
  );
}

const TooltipTrigger = TooltipPrimitive.Trigger;

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content> & { arrow?: boolean }
>(({ className, sideOffset = 4, arrow, children, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={arrow ? 0 : sideOffset}
      arrowPadding={arrow ? 16 : undefined}
      collisionPadding={8}
      className={cn(
        "z-[60] rounded-xl border bg-popover px-3 py-1.5 text-sm text-popover-foreground shadow-md data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
        arrow
          ? "overflow-visible"
          : "overflow-hidden data-[state=open]:zoom-in-95 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
        className,
      )}
      {...props}
    >
      {children}
      {arrow && (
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
      )}
    </TooltipPrimitive.Content>
  </TooltipPrimitive.Portal>
));
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
