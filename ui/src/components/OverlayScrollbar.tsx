import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

const TRACK_INSET_PX = 4;

/**
 * Floating overlay scrollbar for a scroller whose native bar is hidden
 * (`scrollbar-none`). Renders a thin rounded thumb over the content's right
 * edge that fades in while the content is scrolled and fades out after a
 * short idle delay -- so it never reserves horizontal space the way a native
 * (non-overlay) scrollbar does. The thumb is draggable like a real bar.
 *
 * Mount it as a sibling of the scroller inside a `relative` parent that
 * matches the scroller's box (the thumb positions itself against that
 * parent). Pass the scroller's ref.
 * Set `alwaysVisible` for compact menus where scrollability must remain clear.
 */
export function OverlayScrollbar({
  scrollRef,
  alwaysVisible = false,
  size = "thin",
  axis = "y",
  onScrollIntent,
}: {
  scrollRef: RefObject<HTMLElement | null>;
  alwaysVisible?: boolean;
  size?: "thin" | "wide";
  /** Which way this bar scrolls: down the right edge (y, the default) or
   *  along the bottom (x). A surface that scrolls both ways mounts one of
   *  each (the team map, 2026-09-15). */
  axis?: "x" | "y";
  onScrollIntent?: (delta: number) => void;
}) {
  const vertical = axis === "y";
  // `top` and `height` are along the axis: the thumb's start and length.
  const [thumb, setThumb] = useState<{ top: number; height: number } | null>(null);
  const [visible, setVisible] = useState(false);
  const hideTimer = useRef<number | undefined>(undefined);
  const dragRef = useRef<{ startY: number; startScrollTop: number } | null>(null);

  const update = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const scrollTop = vertical ? el.scrollTop : el.scrollLeft;
    const scrollHeight = vertical ? el.scrollHeight : el.scrollWidth;
    const clientHeight = vertical ? el.clientHeight : el.clientWidth;
    // Content fits: no bar at all.
    if (scrollHeight <= clientHeight + 1) {
      setThumb(null);
      return;
    }
    const trackHeight = Math.max(0, clientHeight - TRACK_INSET_PX * 2);
    const thumbHeight = Math.min(
      trackHeight,
      Math.max(24, (clientHeight / scrollHeight) * trackHeight),
    );
    const maxTop = trackHeight - thumbHeight;
    const top = (scrollTop / (scrollHeight - clientHeight)) * maxTop;
    setThumb({ top, height: thumbHeight });
  }, [scrollRef, vertical]);

  // Reveal the bar and schedule its fade-out. Dragging pins it visible; the
  // pointer-up handler re-schedules the hide.
  const reveal = useCallback(() => {
    setVisible(true);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      if (!dragRef.current) setVisible(false);
    }, 2000);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      update();
      reveal();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    // Track geometry changes (sidebar resize, collapse/expand). Content
    // growth without a scroll leaves the thumb stale, but it's invisible
    // then -- the next scroll recomputes before the fade-in.
    const ro = new ResizeObserver(update);
    ro.observe(el);
    const mo = new MutationObserver(update);
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    update();
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
      mo.disconnect();
      window.clearTimeout(hideTimer.current);
    };
  }, [scrollRef, update, reveal]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      startY: vertical ? e.clientY : e.clientX,
      startScrollTop: vertical ? el.scrollTop : el.scrollLeft,
    };
    setVisible(true);
    window.clearTimeout(hideTimer.current);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    const drag = dragRef.current;
    if (!el || !drag || !thumb) return;
    const scrollHeight = vertical ? el.scrollHeight : el.scrollWidth;
    const clientHeight = vertical ? el.clientHeight : el.clientWidth;
    const maxTop = clientHeight - TRACK_INSET_PX * 2 - thumb.height;
    if (maxTop <= 0) return;
    const dy = (vertical ? e.clientY : e.clientX) - drag.startY;
    const nextScrollTop = drag.startScrollTop + (dy / maxTop) * (scrollHeight - clientHeight);
    if (vertical) {
      onScrollIntent?.(nextScrollTop - el.scrollTop);
      el.scrollTop = nextScrollTop;
    } else {
      el.scrollLeft = nextScrollTop;
    }
  };
  // Shared by pointerup AND pointercancel: a touch drag interrupted by a
  // system gesture fires only pointercancel, and without clearing the drag
  // there the reveal() timer would refuse to hide the thumb forever.
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch { /* pointer already gone (cancelled touch) */ }
    reveal();
  };

  if (!thumb) return null;
  // Outer div = a full-height overlay track and wider grab zone; inner div =
  // the visible thumb. Neither participates in layout, so no content width is
  // reserved.
  return (
    <div
      aria-hidden
      data-overlay-scrollbar
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      data-axis={axis}
      className={`group absolute z-30 cursor-grab transition-opacity duration-300 active:cursor-grabbing touch-none ${
        vertical ? "inset-y-1 right-0" : "inset-x-1 bottom-0"
      } ${
        vertical ? (size === "wide" ? "w-3" : "w-2") : size === "wide" ? "h-3" : "h-2"
      } ${
        alwaysVisible || visible ? "opacity-100" : "opacity-0 pointer-events-none"
      }`}
    >
      {/* [corner-shape:round] opts the thumb out of the global squircle
          curvature -- on a 6px pill the squircle flattens the end caps into
          near-square ends; circular rounding keeps them properly domed. */}
      <div
        className={`absolute rounded-full [corner-shape:round] transition-colors duration-300 group-hover:bg-muted-foreground/80 group-active:bg-muted-foreground ${
          alwaysVisible && !visible ? "bg-muted-foreground/25" : "bg-muted-foreground/65"
        } ${
          vertical
            ? (size === "wide" ? "right-0.5 w-1.5" : "right-0.5 w-1")
            : size === "wide" ? "bottom-0.5 h-1.5" : "bottom-0.5 h-1"
        }`}
        style={vertical ? { top: thumb.top, height: thumb.height } : { left: thumb.top, width: thumb.height }}
      />
    </div>
  );
}
