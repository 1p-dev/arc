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
  onScrollIntent,
}: {
  scrollRef: RefObject<HTMLElement | null>;
  alwaysVisible?: boolean;
  size?: "thin" | "wide";
  onScrollIntent?: (deltaY: number) => void;
}) {
  const [thumb, setThumb] = useState<{ top: number; height: number } | null>(null);
  const [visible, setVisible] = useState(false);
  const hideTimer = useRef<number | undefined>(undefined);
  const dragRef = useRef<{ startY: number; startScrollTop: number } | null>(null);

  const update = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const { scrollTop, scrollHeight, clientHeight } = el;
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
  }, [scrollRef]);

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
    dragRef.current = { startY: e.clientY, startScrollTop: el.scrollTop };
    setVisible(true);
    window.clearTimeout(hideTimer.current);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    const drag = dragRef.current;
    if (!el || !drag || !thumb) return;
    const { scrollHeight, clientHeight } = el;
    const maxTop = clientHeight - TRACK_INSET_PX * 2 - thumb.height;
    if (maxTop <= 0) return;
    const dy = e.clientY - drag.startY;
    const nextScrollTop = drag.startScrollTop + (dy / maxTop) * (scrollHeight - clientHeight);
    onScrollIntent?.(nextScrollTop - el.scrollTop);
    el.scrollTop = nextScrollTop;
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
      className={`group absolute inset-y-1 right-0 z-30 cursor-grab transition-opacity duration-300 active:cursor-grabbing touch-none ${
        size === "wide" ? "w-3" : "w-2"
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
          size === "wide" ? "right-0.5 w-1.5" : "right-0.5 w-1"
        }`}
        style={{ top: thumb.top, height: thumb.height }}
      />
    </div>
  );
}
