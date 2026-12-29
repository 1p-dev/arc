import type { ReactNode } from "react";
import { Collapsible, CollapsibleContent } from "./collapsible";

/**
 * What opens under a row that has its own button and `aria-expanded`: what is below slides away and back, and never
 * jumps. The body is there only while it shows, and is not clipped once it is open.
 *
 * This stays in the page while it is closed, with no height. So the space above the body goes inside (`className`, or
 * the child's own margin), never as a `space-y` or `gap` of the box around it, which would leave a gap when closed.
 */
export function ExpandingBody({ open, className, children }: { open: boolean; className?: string; children: ReactNode }) {
  return (
    <Collapsible open={open}>
      <CollapsibleContent clipsAtRest={false} className={className}>
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}
