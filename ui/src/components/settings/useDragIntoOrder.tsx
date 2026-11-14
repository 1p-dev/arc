import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { scrollParentOf } from "@/hooks/reorder-drag-geometry";

/** Pointer travel before a press is a drag, so a tap on the grip opens its menu instead. */
const DRAG_THRESHOLD_PX = 4;
/** How near the scroller's edge the pointer must be before the page follows, and how far it moves per frame. */
const AUTOSCROLL_EDGE_PX = 48;
const AUTOSCROLL_STEP_PX = 12;
/** A drop this far above or below the order's list still lands at its top or its end. */
const LIST_REACH_PX = 24;

export interface DragIntoOrder {
  /** The model being dragged, where the pointer is, and where it would land in the order (null: off the list). */
  drag: { key: string; name: string; x: number; y: number; index: number | null } | null;
  /** Spread on a row's grip. A tap opens the row's menu; a drag carries the model. */
  gripProps: (
    key: string,
    name: string,
    onTap: () => void,
  ) => {
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
    style: CSSProperties;
  };
}

/**
 * Where a model dropped at the pointer lands in the default order: how many of
 * its rows sit above the pointer's mid-line, or null when the pointer is off
 * the list. `list` is the order's own list (its rows carry `data-routing-row`).
 */
export function orderIndexAt(list: HTMLElement | null, x: number, y: number): number | null {
  if (!list) return null;
  const box = list.getBoundingClientRect();
  if (x < box.left || x > box.right || y < box.top - LIST_REACH_PX || y > box.bottom + LIST_REACH_PX) return null;
  let index = 0;
  for (const row of list.querySelectorAll<HTMLElement>("[data-routing-row]")) {
    const rect = row.getBoundingClientRect();
    if (y > rect.top + rect.height / 2) index += 1;
  }
  return index;
}

/**
 * Dragging a model from "Also used automatically" into the default order on
 * Agent Models (Frank, 2026-11-14). Pointer Events on the grip alone, as the
 * routing list's own drag, so it works by finger and the page still scrolls;
 * the page follows the pointer near its edges. The drop lands at the place in
 * the order under the pointer.
 */
export function useDragIntoOrder(list: () => HTMLElement | null, onDrop: (key: string, index: number) => void): DragIntoOrder {
  const pressRef = useRef<{ key: string; name: string; x: number; y: number; moved: boolean; index: number | null } | null>(null);
  const pointerRef = useRef({ x: 0, y: 0 });
  const scrollerRef = useRef<HTMLElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const [drag, setDrag] = useState<DragIntoOrder["drag"]>(null);

  const stopAutoScroll = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
  }, []);
  useEffect(() => stopAutoScroll, [stopAutoScroll]);

  const aim = useCallback(() => {
    const press = pressRef.current;
    if (!press) return;
    const { x, y } = pointerRef.current;
    press.index = orderIndexAt(list(), x, y);
    setDrag({ key: press.key, name: press.name, x, y, index: press.index });
  }, [list]);

  const runAutoScroll = useCallback(() => {
    rafRef.current = null;
    const scroller = scrollerRef.current;
    if (!pressRef.current || !scroller) return;
    const rect = scroller.getBoundingClientRect();
    const { y } = pointerRef.current;
    const delta = y < rect.top + AUTOSCROLL_EDGE_PX ? -AUTOSCROLL_STEP_PX : y > rect.bottom - AUTOSCROLL_EDGE_PX ? AUTOSCROLL_STEP_PX : 0;
    if (delta !== 0) {
      scroller.scrollTop += delta;
      aim();
    }
    rafRef.current = requestAnimationFrame(runAutoScroll);
  }, [aim]);

  const end = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    const press = pressRef.current;
    pressRef.current = null;
    scrollerRef.current = null;
    stopAutoScroll();
    setDrag(null);
    return press;
  };

  const gripProps: DragIntoOrder["gripProps"] = (key, name, onTap) => ({
    onPointerDown: (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      // The grip is also its menu's trigger: the menu opens on a tap, not on the press that may start a drag.
      event.preventDefault();
      pressRef.current = { key, name, x: event.clientX, y: event.clientY, moved: false, index: null };
      pointerRef.current = { x: event.clientX, y: event.clientY };
      scrollerRef.current = scrollParentOf(event.currentTarget);
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove: (event) => {
      const press = pressRef.current;
      if (!press) return;
      pointerRef.current = { x: event.clientX, y: event.clientY };
      if (!press.moved) {
        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_THRESHOLD_PX) return;
        press.moved = true;
        if (rafRef.current === null) rafRef.current = requestAnimationFrame(runAutoScroll);
      }
      aim();
    },
    onPointerUp: (event) => {
      const press = end(event);
      if (!press) return;
      if (!press.moved) onTap();
      else if (press.index !== null) onDrop(press.key, press.index);
    },
    onPointerCancel: (event) => {
      end(event);
    },
    style: { touchAction: "none" },
  });

  return { drag, gripProps };
}
