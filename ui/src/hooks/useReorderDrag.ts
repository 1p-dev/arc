import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";

/**
 * Drag-to-reorder for a vertical list, driven by Pointer Events so it works
 * with a mouse, a finger and a pen through one code path.
 *
 * This deliberately replaces HTML5 drag-and-drop, which cannot do the job:
 * `dragstart` never fires from touch, so reordering was mouse-only, and a
 * `draggable` row swallows touch scrolling on iOS Safari, which left the
 * providers list unreachable on a phone.
 *
 * Only the drag HANDLE is wired up. `handleProps` carries `touch-action: none`
 * so a press on the grip drags instead of scrolling, while every other part of
 * the row stays ordinary scrollable surface.
 *
 * Usage: spread `itemProps(i)` on each row and `handleProps(i)` on its grip,
 * then render `activeIndex` / `overIndex` however the list wants.
 */

/** Marks a reorderable row. The hook hit-tests these to find the drop target. */
const ITEM_ATTR = "data-reorder-item";

/** Pointer travel before a press counts as a drag, so a tap on the grip (or a
 *  slightly shaky finger) does not reorder anything. */
const DRAG_THRESHOLD_PX = 4;

/** How near the scroll container's edge the pointer must get before the list
 *  follows, and how far it moves per frame. Without this, a list taller than
 *  the screen cannot be reordered on a phone: there is nowhere to drag to. */
const AUTOSCROLL_EDGE_PX = 48;
const AUTOSCROLL_STEP_PX = 12;

/** Nearest ancestor that actually scrolls vertically, if any. */
function scrollParentOf(el: Element | null): HTMLElement | null {
  for (let node = el?.parentElement ?? null; node; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
      node.scrollHeight > node.clientHeight
    ) {
      return node;
    }
  }
  return null;
}

/** Row index under a viewport point, or null if the point is off the list. */
function indexAtPoint(x: number, y: number): number | null {
  const hit = document.elementFromPoint(x, y);
  const row = hit instanceof Element ? hit.closest(`[${ITEM_ATTR}]`) : null;
  if (!(row instanceof HTMLElement)) return null;
  const raw = row.getAttribute(ITEM_ATTR);
  const index = raw === null ? Number.NaN : Number(raw);
  return Number.isInteger(index) ? index : null;
}

export type ReorderDrag = {
  /** Row currently being dragged, or null. */
  activeIndex: number | null;
  /** Row currently under the pointer as a drop target, or null. */
  overIndex: number | null;
  /** Spread onto row `index`. */
  itemProps: (index: number) => { [ITEM_ATTR]: number };
  /** Spread onto the drag handle inside row `index`. */
  handleProps: (index: number) => {
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
    style: CSSProperties;
  };
};

export function useReorderDrag(
  onReorder: (from: number, to: number) => void,
): ReorderDrag {
  const fromRef = useRef<number | null>(null);
  const startYRef = useRef(0);
  const movedRef = useRef(false);
  const pointerYRef = useRef(0);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const rafRef = useRef<number | null>(null);

  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);

  const stopAutoScroll = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
  }, []);

  const reset = useCallback(() => {
    fromRef.current = null;
    movedRef.current = false;
    scrollerRef.current = null;
    stopAutoScroll();
    setActiveIndex(null);
    setOverIndex(null);
  }, [stopAutoScroll]);

  // A drag can outlive the component (route change mid-gesture), so make sure
  // the loop never keeps running against an unmounted tree.
  useEffect(() => stopAutoScroll, [stopAutoScroll]);

  const runAutoScroll = useCallback(() => {
    rafRef.current = null;
    const scroller = scrollerRef.current;
    if (fromRef.current === null || !scroller) return;

    const rect = scroller.getBoundingClientRect();
    const y = pointerYRef.current;
    let delta = 0;
    if (y < rect.top + AUTOSCROLL_EDGE_PX) delta = -AUTOSCROLL_STEP_PX;
    else if (y > rect.bottom - AUTOSCROLL_EDGE_PX) delta = AUTOSCROLL_STEP_PX;

    if (delta !== 0) {
      scroller.scrollTop += delta;
      // The list moved under a stationary finger, so re-resolve the target.
      setOverIndex(indexAtPoint(rect.left + rect.width / 2, y));
    }
    rafRef.current = requestAnimationFrame(runAutoScroll);
  }, []);

  const handleProps = useCallback(
    (index: number) => ({
      onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
        // Ignore secondary mouse buttons; touch and pen report button 0.
        if (event.pointerType === "mouse" && event.button !== 0) return;
        fromRef.current = index;
        startYRef.current = event.clientY;
        pointerYRef.current = event.clientY;
        movedRef.current = false;
        scrollerRef.current = scrollParentOf(event.currentTarget);
        event.currentTarget.setPointerCapture(event.pointerId);
      },

      onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
        if (fromRef.current === null) return;
        pointerYRef.current = event.clientY;

        if (!movedRef.current) {
          if (Math.abs(event.clientY - startYRef.current) < DRAG_THRESHOLD_PX) return;
          movedRef.current = true;
          setActiveIndex(fromRef.current);
          if (rafRef.current === null) rafRef.current = requestAnimationFrame(runAutoScroll);
        }
        setOverIndex(indexAtPoint(event.clientX, event.clientY));
      },

      onPointerUp: (event: ReactPointerEvent<HTMLElement>) => {
        const from = fromRef.current;
        const to = movedRef.current ? indexAtPoint(event.clientX, event.clientY) : null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        reset();
        if (from !== null && to !== null && from !== to) onReorder(from, to);
      },

      onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        reset();
      },

      // The handle owns vertical gestures. Everything else on the row keeps
      // scrolling normally, which is the whole point of a handle.
      style: { touchAction: "none" } as CSSProperties,
    }),
    [onReorder, reset, runAutoScroll],
  );

  const itemProps = useCallback(
    (index: number) => ({ [ITEM_ATTR]: index }) as { [ITEM_ATTR]: number },
    [],
  );

  return { activeIndex, overIndex, itemProps, handleProps };
}
