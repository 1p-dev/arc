import * as CollapsiblePrimitive from "@radix-ui/react-collapsible";
import { forwardRef, type ComponentPropsWithoutRef, type ElementRef } from "react";

import { cn } from "@/lib/utils";

const Collapsible = CollapsiblePrimitive.Root;

const CollapsibleTrigger = CollapsiblePrimitive.CollapsibleTrigger;

/**
 * A collapsible's body, opening and closing as a whole: its height animates from nothing to Radix's measured height
 * and back, with nothing inside showing before or after (the operator's principles of 25 Nov 2026, "expand and collapse
 * never jump"). The caller's classes (padding, borders, spacing) go on an inner box, which is a flow root so a first
 * or last child's margin is inside the measured height: on the animated box they would show at zero height and snap
 * in or out at the ends. A body that manages its own showing (`asChild`, `forceMount`) is passed through as it is.
 */
const CollapsibleContent = forwardRef<
  ElementRef<typeof CollapsiblePrimitive.CollapsibleContent>,
  ComponentPropsWithoutRef<typeof CollapsiblePrimitive.CollapsibleContent>
>(function CollapsibleContent({ className, children, ...props }, ref) {
  if (props.asChild || props.forceMount) {
    return (
      <CollapsiblePrimitive.CollapsibleContent ref={ref} className={className} {...props}>
        {children}
      </CollapsiblePrimitive.CollapsibleContent>
    );
  }
  return (
    <CollapsiblePrimitive.CollapsibleContent
      ref={ref}
      className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down motion-reduce:animate-none"
      {...props}
    >
      <div className={cn("flow-root", className)}>{children}</div>
    </CollapsiblePrimitive.CollapsibleContent>
  );
});

export { Collapsible, CollapsibleTrigger, CollapsibleContent };
