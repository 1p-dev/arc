import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";

import { cn } from "@/lib/utils";

const Popover = PopoverPrimitive.Root;

const PopoverTrigger = PopoverPrimitive.Trigger;

const PopoverContent = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content> & { arrow?: boolean }
>(({ className, align = "center", sideOffset = 4, arrow, children, ...props }, ref) => (
  <PopoverPrimitive.Portal>
    <PopoverPrimitive.Content
      ref={ref}
      align={align}
      // With an arrow the content sits flush against the trigger so the nub
      // bridges the gap (mirrors DropdownMenuContent).
      sideOffset={arrow ? 0 : sideOffset}
      arrowPadding={arrow ? 16 : undefined}
      className={cn(
        "z-50 w-72 rounded-xl border bg-popover p-4 text-popover-foreground shadow-md outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
        className,
      )}
      {...props}
    >
      {children}
      {arrow && (
        <PopoverPrimitive.Arrow asChild width={20} height={10}>
          <svg viewBox="0 -2 20 12" className="relative z-10 block !-my-px">
            {/* filled triangle — extends 2px past base to cover content border */}
            <polygon points="0,-2 10,10 20,-2" fill="hsl(var(--popover))" />
            {/* only the two angled sides get a border stroke */}
            <polyline points="0,0 10,10 20,0" fill="none" stroke="hsl(var(--border))" strokeWidth="1" strokeLinejoin="round" />
          </svg>
        </PopoverPrimitive.Arrow>
      )}
    </PopoverPrimitive.Content>
  </PopoverPrimitive.Portal>
));
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

export { Popover, PopoverTrigger, PopoverContent };
