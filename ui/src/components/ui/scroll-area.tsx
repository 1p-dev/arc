import * as React from "react";
import * as ScrollAreaPrimitive from "@radix-ui/react-scroll-area";
import { useReducedMotion } from "framer-motion";

import { scrollFadeThumbClass } from "@/lib/scroll-fade";
import { cn } from "@/lib/utils";

/** How long the fading thumb stays after scrolling stops (operator, 2026-09-24: "fade in / out"). */
export const SCROLL_FADE_DELAY_MS = 1000;

type ScrollAreaProps = React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.Root> & {
  /**
   * A subtle scrollbar: a thin, low-contrast thumb with no track, invisible at
   * rest. It fades in while the area scrolls or while the pointer is over it,
   * and out again SCROLL_FADE_DELAY_MS after scrolling stops. With reduced
   * motion it shows and hides without the fade. The viewport becomes focusable
   * so the keyboard scrolls it; give it an `aria-label` through `viewportProps`.
   */
  fadeScrollbar?: boolean;
  viewportProps?: React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.Viewport>;
};

const ScrollArea = React.forwardRef<React.ElementRef<typeof ScrollAreaPrimitive.Root>, ScrollAreaProps>(
  ({ className, children, fadeScrollbar = false, viewportProps, type, ...props }, ref) => {
    const [scrolling, setScrolling] = React.useState(false);
    const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    React.useEffect(
      () => () => {
        if (timer.current) clearTimeout(timer.current);
      },
      [],
    );
    const onScroll = (event: React.UIEvent<HTMLDivElement>) => {
      viewportProps?.onScroll?.(event);
      if (!fadeScrollbar) return;
      setScrolling(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setScrolling(false), SCROLL_FADE_DELAY_MS);
    };
    return (
      <ScrollAreaPrimitive.Root
        ref={ref}
        {...props}
        // The fading bar stays mounted so it can fade; its visibility is ours.
        type={fadeScrollbar ? "always" : type}
        className={cn("relative overflow-hidden", fadeScrollbar && "group/scroll", className)}
        data-scrolling={fadeScrollbar && scrolling ? "" : undefined}
      >
        <ScrollAreaPrimitive.Viewport
          {...viewportProps}
          tabIndex={fadeScrollbar ? (viewportProps?.tabIndex ?? 0) : viewportProps?.tabIndex}
          onScroll={onScroll}
          className={cn(
            "h-full w-full rounded-[inherit]",
            fadeScrollbar && "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            viewportProps?.className,
          )}
        >
          {children}
        </ScrollAreaPrimitive.Viewport>
        <ScrollBar fade={fadeScrollbar} />
        <ScrollAreaPrimitive.Corner />
      </ScrollAreaPrimitive.Root>
    );
  },
);
ScrollArea.displayName = ScrollAreaPrimitive.Root.displayName;

const ScrollBar = React.forwardRef<
  React.ElementRef<typeof ScrollAreaPrimitive.ScrollAreaScrollbar>,
  React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.ScrollAreaScrollbar> & { fade?: boolean }
>(({ className, orientation = "vertical", fade = false, ...props }, ref) => {
  const reducedMotion = useReducedMotion();
  return (
    <ScrollAreaPrimitive.ScrollAreaScrollbar
      ref={ref}
      orientation={orientation}
      className={cn(
        "flex touch-none select-none",
        !fade && "transition-colors",
        !fade && orientation === "vertical" && "h-full w-2.5 border-l border-l-transparent p-[1px]",
        !fade && orientation === "horizontal" && "h-2.5 flex-col border-t border-t-transparent p-[1px]",
        // Thin, no track: the thumb alone, about 6px.
        fade && orientation === "vertical" && "h-full w-1.5 p-px",
        fade && orientation === "horizontal" && "h-1.5 flex-col p-px",
        className,
      )}
      {...props}
    >
      <ScrollAreaPrimitive.ScrollAreaThumb
        data-scroll-fade-thumb={fade ? "" : undefined}
        className={cn(
          "relative flex-1 rounded-full",
          !fade && "bg-border",
          fade && scrollFadeThumbClass(Boolean(reducedMotion)),
        )}
      />
    </ScrollAreaPrimitive.ScrollAreaScrollbar>
  );
});
ScrollBar.displayName = ScrollAreaPrimitive.ScrollAreaScrollbar.displayName;

export { ScrollArea, ScrollBar };
