import { forwardRef, useCallback, useRef, type HTMLAttributes, type Ref } from "react";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { cn } from "@/lib/utils";

/**
 * A scroller whose bars take no room: the native bar is hidden (`scrollbar-none`) and a thin overlay bar
 * (`OverlayScrollbar`) is drawn over the content's edge while it scrolls, so nothing shifts when the content grows past
 * the box (the operator's principles of 25 Nov 2026, "quiet scroll bars", dev-skills/router-design).
 *
 * Two boxes: the frame, `relative`, takes the scroller's place in its parent's layout (`frameClassName`: `h-full`,
 * `min-h-0 flex-1`); the scroller fills it and scrolls (`className`: its overflow and padding). Other props, a
 * forwarded ref included, go to the scroller. `axis="both"` adds a bar along the bottom for wide content (a table, a
 * long code line); each bar shows only when its axis overflows.
 */
export const QuietScroller = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement> & { frameClassName?: string; axis?: "y" | "both"; [data: `data-${string}`]: string | undefined }
>(function QuietScroller({ frameClassName, className, axis = "y", children, ...rest }, ref) {
  const own = useRef<HTMLDivElement | null>(null);
  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      own.current = node;
      assign(ref, node);
    },
    [ref],
  );
  return (
    <div className={cn("relative min-h-0", frameClassName)}>
      <div ref={setRef} className={cn("scrollbar-none h-full", className)} {...rest}>
        {children}
      </div>
      <OverlayScrollbar scrollRef={own} />
      {axis === "both" && <OverlayScrollbar scrollRef={own} axis="x" />}
    </div>
  );
});

function assign(ref: Ref<HTMLDivElement> | undefined, node: HTMLDivElement | null) {
  if (typeof ref === "function") ref(node);
  else if (ref) (ref as { current: HTMLDivElement | null }).current = node;
}
