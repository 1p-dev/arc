import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { cn } from "@/lib/utils";
import { RAIL_ENTRY_PX, RAIL_STEP_PX } from "./app-rail-measures";

/** How far the fade reaches over the entries, and the room an entry brought into view keeps from the edge. */
const EDGE_FADE_PX = 24;

const FADE =
  "pointer-events-none absolute inset-x-0 z-10 h-6 transition-opacity duration-150 motion-reduce:transition-none";
const FADE_TOP = "top-0 bg-[linear-gradient(to_bottom,hsl(var(--sidebar-background)),hsl(var(--sidebar-background)/0))]";
const FADE_BOTTOM = "bottom-0 bg-[linear-gradient(to_top,hsl(var(--sidebar-background)),hsl(var(--sidebar-background)/0))]";

/** What a part of the rail does: it scrolls, or it holds the part that does, or it lies at its full height in it. */
export type AppRailScrollerMode = "scrolls" | "holds" | "lies";

export interface AppRailScrollerProps {
  mode: AppRailScrollerMode;
  /** The project to bring into view, by its key. Only for the middle: a part with the top in it starts at the top. */
  hereKey?: string;
  /** Natural top offset (px) of a sticky entry inside this scroller (All in the scrolling middle), or undefined when none. */
  stickyAtPx?: number;
  /** The box, whose height is the room there is. */
  boxRef?: RefObject<HTMLDivElement>;
  /** What is in it, at its full height. */
  contentRef?: RefObject<HTMLDivElement>;
  className?: string;
  children: ReactNode;
}

interface RevealState {
  /** The initial `hereKey` kept in view during reload, or null before any entry was laid out. */
  key: string | null;
  /** True once the person scrolled (or interacted with the scroller) or switched away from the initial project. */
  handedOver: boolean;
  /** The `scrollTop` left by our last reveal check, to detect scroll changes even without a scroll event. */
  scrollTop: number | null;
  /** Layout signature already revealed, so identical rerenders or observer ticks never re-scroll. */
  signature: string | null;
}

/**
 * A part of the rail that can scroll. Which one does depends on the window's height (`useRailRoom`), and changes without
 * an entry being mounted anew. An edge with more beyond it fades: a strip of the rail's own tone laid over the entries,
 * not a mask on them, which would redraw the group on every frame of a scroll and cost its names their sharp text.
 *
 * The project the person is in is brought into view as the rail settles after a reload or when the middle starts to
 * scroll, retrying until the entry is mounted and laid out and following late order or height changes before the person
 * interacts. Once they scroll or move on, the scroll is theirs. Where the top scrolls too it is not, or Chats and Inbox
 * would be gone on arrival.
 */
export function AppRailScroller({ mode, hereKey, stickyAtPx, boxRef, contentRef, className, children }: AppRailScrollerProps) {
  const scrolls = mode === "scrolls";
  const scrollerRef = useRef<HTMLDivElement>(null);
  const ownContentRef = useRef<HTMLDivElement>(null);
  const content = contentRef ?? ownContentRef;
  const revealRef = useRef<RevealState>({ key: null, handedOver: false, scrollTop: null, signature: null });
  const [more, setMore] = useState({ above: false, below: false, stuck: stickyAtPx === 0, tight: false });

  const measure = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const above = el.scrollTop > 1;
    const below = el.scrollHeight - el.clientHeight - el.scrollTop > 1;
    const stuck = stickyAtPx !== undefined && el.scrollTop >= stickyAtPx;
    const tight =
      stickyAtPx !== undefined &&
      el.clientHeight > 0 &&
      el.clientHeight < RAIL_STEP_PX + RAIL_ENTRY_PX + 2 * EDGE_FADE_PX;
    setMore((was) =>
      was.above === above && was.below === below && was.stuck === stuck && was.tight === tight
        ? was
        : { above, below, stuck, tight },
    );
  }, [stickyAtPx]);

  const markUserScroll = useCallback(() => {
    revealRef.current.handedOver = true;
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    const state = revealRef.current;
    if (el && state.scrollTop !== null && Math.abs(el.scrollTop - state.scrollTop) > 1) {
      state.handedOver = true;
    }
    measure();
  }, [measure]);

  const reveal = useCallback(() => {
    const scroller = scrollerRef.current;
    const state = revealRef.current;
    if (!scrolls || state.handedOver || !hereKey || !scroller) return;
    if (state.key !== null && state.key !== hereKey) {
      state.handedOver = true;
      return;
    }
    if (state.scrollTop !== null && Math.abs(scroller.scrollTop - state.scrollTop) > 1) {
      state.handedOver = true;
      return;
    }
    const entry = scroller.querySelector<HTMLElement>("[data-app-rail-here]");
    if (!entry) return;
    const view = scroller.getBoundingClientRect();
    if (view.height <= 0) return;
    const stickyInset = stickyAtPx !== undefined && !entry.hasAttribute("data-app-rail-sticky") ? RAIL_STEP_PX : 0;
    const parent = entry.parentElement;
    const index = parent ? Array.prototype.indexOf.call(parent.children, entry) : -1;
    const signature = `${hereKey}|${index}|${entry.offsetTop}|${Math.round(view.height)}|${stickyInset}`;
    if (state.signature === signature) return;

    const box = entry.getBoundingClientRect();
    const room = view.height - stickyInset;
    const edgePad =
      room >= RAIL_ENTRY_PX + 2 * EDGE_FADE_PX
        ? EDGE_FADE_PX
        : Math.max(0, Math.floor((room - RAIL_ENTRY_PX) / 2));
    const before = scroller.scrollTop;
    if (box.bottom > view.bottom - edgePad) {
      const delta = box.bottom - view.bottom + edgePad;
      const maxDelta = box.height > room ? Math.max(0, box.top - (view.top + stickyInset)) : delta;
      scroller.scrollTop += Math.min(delta, maxDelta);
    } else if (box.top < view.top + stickyInset) {
      scroller.scrollTop -= view.top + stickyInset - box.top + edgePad;
    }
    const after = scroller.scrollTop;
    state.key = hereKey;
    state.scrollTop = after;
    state.signature = signature;
    if (after !== before) measure();
  }, [hereKey, measure, scrolls, stickyAtPx]);

  useLayoutEffect(() => {
    if (!scrolls) {
      revealRef.current = { key: null, handedOver: false, scrollTop: null, signature: null };
      return;
    }
    reveal();
  }, [children, reveal, scrolls]);

  useEffect(() => {
    if (!scrolls) return;
    const onResize = () => {
      reveal();
      measure();
    };
    measure();
    const observer = new ResizeObserver(onResize);
    if (scrollerRef.current) observer.observe(scrollerRef.current);
    if (content.current) observer.observe(content.current);
    return () => observer.disconnect();
  }, [content, measure, reveal, scrolls]);

  const hasSticky = scrolls && stickyAtPx !== undefined;
  const topFadeBelowSticky = hasSticky && (stickyAtPx === 0 || more.stuck);
  const fills = "flex min-h-0 flex-1 flex-col";
  return (
    <div ref={boxRef} className={cn("relative", mode === "lies" ? "flex shrink-0 flex-col" : fills)}>
      <div
        ref={scrollerRef}
        data-app-rail-scroller={scrolls ? "" : undefined}
        data-app-rail-sticky-top={hasSticky ? RAIL_STEP_PX : undefined}
        onScroll={scrolls ? handleScroll : undefined}
        onWheel={scrolls ? markUserScroll : undefined}
        onTouchMove={scrolls ? markUserScroll : undefined}
        onPointerDown={scrolls ? markUserScroll : undefined}
        style={
          hasSticky
            ? {
                scrollPaddingTop: RAIL_STEP_PX + (more.tight ? 0 : EDGE_FADE_PX),
                ...(more.tight ? { scrollPaddingBottom: 0 } : {}),
              }
            : undefined
        }
        className={
          scrolls ? "min-h-0 flex-1 scroll-py-6 overflow-y-auto overscroll-contain bg-sidebar scrollbar-none" : mode === "holds" ? fills : undefined
        }
      >
        <div ref={content} className={cn(mode === "holds" ? fills : "flex flex-col", className)}>{children}</div>
      </div>
      {scrolls ? (
        <>
          <div
            aria-hidden="true"
            data-app-rail-fade="above"
            style={topFadeBelowSticky ? { top: RAIL_STEP_PX } : undefined}
            className={cn(FADE, FADE_TOP, more.above ? "opacity-100" : "opacity-0")}
          />
          <div aria-hidden="true" data-app-rail-fade="below" className={cn(FADE, FADE_BOTTOM, more.below ? "opacity-100" : "opacity-0")} />
        </>
      ) : null}
    </div>
  );
}
