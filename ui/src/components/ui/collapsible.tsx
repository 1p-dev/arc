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
 *
 * `clipsAtRest={false}` clips the body only while it moves (the keyframes in tailwind.config.ts carry that clip): for
 * one that can grow very tall, since Chrome paints nothing of a body past its texture limit in a rounded clip
 * (PromptTab.clip.test.tsx), and for one with focus rings or shadows at its edge.
 *
 * `motion-safe:` on the moves, not `motion-reduce:animate-none` beside them: that loses to `data-[state=…]:`, which
 * is the more specific, and the body would still move for a person who switched motion off.
 */
const CollapsibleContent = forwardRef<
  ElementRef<typeof CollapsiblePrimitive.CollapsibleContent>,
  ComponentPropsWithoutRef<typeof CollapsiblePrimitive.CollapsibleContent> & { clipsAtRest?: boolean }
>(function CollapsibleContent({ className, children, clipsAtRest = true, ...props }, ref) {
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
      className={cn(
        "motion-safe:data-[state=closed]:animate-collapsible-up motion-safe:data-[state=open]:animate-collapsible-down",
        // A flow root where it does not clip, so the measured height holds the margins inside it either way.
        clipsAtRest ? "overflow-hidden" : "flow-root",
      )}
      {...props}
    >
      <div className={cn("flow-root", className)}>{children}</div>
    </CollapsiblePrimitive.CollapsibleContent>
  );
});

export { Collapsible, CollapsibleTrigger, CollapsibleContent };
