import { useRef, type ReactNode, type UIEvent } from "react";
import { QuietScroller } from "@/components/QuietScroller";
import { cn } from "@/lib/utils";

/** How far the window scrolls while the band behind its cross comes in. */
const BAND_FADE_PX = 24;

/**
 * The inside of a dialog or sheet that scrolls as a whole (`scrolls` on its content), under a bar that takes no room.
 * Its closing cross stays in the corner while everything else scrolls. A band in the window's own tone comes in behind
 * the cross as the window scrolls, so nothing runs under it; at the top there is no band. The cross is still the last
 * thing in the window and inside the scroller: Tab reaches it last, and the arrow and page keys scroll from it too.
 */
export function ScrollingWindow({
  children,
  close,
  className,
}: {
  children: ReactNode;
  close: ReactNode;
  /**
   * The inside's layout and padding. A cross taller than the usual sets `--window-band`, the band's height. A window
   * that doesn't stand on the page's tone sets `--window-ground` on its own box, not here: the scroller around this
   * inside paints that tone too.
   */
  className?: string;
}) {
  const band = useRef<HTMLDivElement>(null);
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    if (!band.current) return;
    const shown = Math.min(1, Math.max(0, event.currentTarget.scrollTop / BAND_FADE_PX));
    band.current.style.opacity = String(shown);
    // What the band hides can't be pressed through it; at the top it covers nothing.
    band.current.style.pointerEvents = shown === 1 ? "auto" : "none";
  };
  return (
    <QuietScroller
      frameClassName="flex-auto"
      // A press on plain text puts focus here and not on the window around it, so the arrow and page keys go on scrolling.
      tabIndex={-1}
      // The scroll padding keeps a field that Tab reaches clear of the band. The window's own tone, opaque, lets Chrome
      // scroll this on a layer of its own (FRAME_SCROLLER, chat-settings/frame-layout.ts).
      className="scroll-pt-16 bg-[hsl(var(--window-ground,var(--background)))] overflow-y-auto overscroll-contain outline-none focus-visible:outline-none"
      onScroll={onScroll}
    >
      <div className={cn("relative min-h-full p-6", className)}>
        {children}
        {close ? (
          // As tall as the inside, so the cross can stay at the top all the way down.
          <div className="pointer-events-none absolute inset-0 z-20">
            <div className="sticky top-0 h-0">
              <div
                ref={band}
                aria-hidden
                data-window-band=""
                className="absolute inset-x-0 top-0 h-[var(--window-band,3rem)] border-b border-border bg-[hsl(var(--window-ground,var(--background)))]"
                style={{ opacity: 0, pointerEvents: "none" }}
              />
              <div className="pointer-events-auto">{close}</div>
            </div>
          </div>
        ) : null}
      </div>
    </QuietScroller>
  );
}
