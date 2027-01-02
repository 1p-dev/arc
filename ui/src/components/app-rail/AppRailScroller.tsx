import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { cn } from "@/lib/utils";

const FADE =
  "pointer-events-none absolute inset-x-0 z-10 h-6 transition-opacity duration-150 motion-reduce:transition-none";
const FADE_TOP = "top-0 bg-[linear-gradient(to_bottom,hsl(var(--sidebar-background)),hsl(var(--sidebar-background)/0))]";
const FADE_BOTTOM = "bottom-0 bg-[linear-gradient(to_top,hsl(var(--sidebar-background)),hsl(var(--sidebar-background)/0))]";

/** What a part of the rail does: it scrolls, or it holds the part that does, or it lies at its full height in it. */
export type AppRailScrollerMode = "scrolls" | "holds" | "lies";

export interface AppRailScrollerProps {
  mode: AppRailScrollerMode;
  /** The outer box, whose height is the room there is. */
  boxRef?: RefObject<HTMLDivElement>;
  /** The scrolling element itself, for reading its viewport and scroll position during a drag. */
  scrollerRef?: RefObject<HTMLDivElement>;
  /** What is in it, at its full height. */
  contentRef?: RefObject<HTMLDivElement>;
  /** Paint-only style on the outer box (e.g. `clip-path` while the bottom zone grows upward during a drag). */
  boxStyle?: CSSProperties;
  className?: string;
  children: ReactNode;
}

/**
 * A part of the rail that can scroll. Which one does depends on the window's height (`useRailRoom`), and changes
 * without an entry being mounted anew. An edge with more beyond it fades: a strip of the rail's own tone laid over
 * the entries, not a mask on them, which would redraw the group on every frame of a scroll and cost its names their
 * sharp text.
 */
export function AppRailScroller({ mode, boxRef, scrollerRef, contentRef, boxStyle, className, children }: AppRailScrollerProps) {
  const scrolls = mode === "scrolls";
  const ownScrollerRef = useRef<HTMLDivElement>(null);
  const ownContentRef = useRef<HTMLDivElement>(null);
  const scroller = scrollerRef ?? ownScrollerRef;
  const content = contentRef ?? ownContentRef;
  const [more, setMore] = useState({ above: false, below: false });

  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const above = el.scrollTop > 1;
    const below = el.scrollHeight - el.clientHeight - el.scrollTop > 1;
    setMore((was) => (was.above === above && was.below === below ? was : { above, below }));
  }, [scroller]);

  useEffect(() => {
    if (!scrolls) return;
    measure();
    const observer = new ResizeObserver(measure);
    if (scroller.current) observer.observe(scroller.current);
    if (content.current) observer.observe(content.current);
    return () => observer.disconnect();
  }, [content, measure, scroller, scrolls]);

  const fills = "flex min-h-0 flex-1 flex-col";
  return (
    <div ref={boxRef} style={boxStyle} className={cn("relative", mode === "lies" ? "flex shrink-0 flex-col" : fills)}>
      <div
        ref={scroller}
        data-app-rail-scroller={scrolls ? "" : undefined}
        onScroll={scrolls ? measure : undefined}
        className={
          scrolls
            ? "min-h-0 flex-1 scroll-py-6 overflow-y-auto overscroll-contain bg-sidebar scrollbar-none"
            : mode === "holds"
              ? fills
              : undefined
        }
      >
        <div ref={content} className={cn(mode === "holds" ? fills : "flex flex-col", className)}>
          {children}
        </div>
      </div>
      {scrolls ? (
        <>
          <div aria-hidden="true" data-app-rail-fade="above" className={cn(FADE, FADE_TOP, more.above ? "opacity-100" : "opacity-0")} />
          <div aria-hidden="true" data-app-rail-fade="below" className={cn(FADE, FADE_BOTTOM, more.below ? "opacity-100" : "opacity-0")} />
        </>
      ) : null}
    </div>
  );
}
