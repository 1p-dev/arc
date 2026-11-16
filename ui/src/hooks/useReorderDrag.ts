import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import {
  ITEM_ATTR,
  nearestItem,
  resolveDrop,
  scrollParentOf,
  type ReorderDrop,
  type ZoneProps,
} from "./reorder-drag-geometry";

export type { ReorderDrop } from "./reorder-drag-geometry";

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

/** Pointer travel before a press counts as a drag, so a tap on the grip (or a
 *  slightly shaky finger) does not reorder anything. */
const DRAG_THRESHOLD_PX = 4;

/** How near the scroll container's edge the pointer must get before the list
 *  follows, and how far it moves per frame. Without this, a list taller than
 *  the screen cannot be reordered on a phone: there is nowhere to drag to. */
const AUTOSCROLL_EDGE_PX = 48;
const AUTOSCROLL_STEP_PX = 12;

export type ReorderDrag = {
  /** Row currently being dragged, or null. */
  activeIndex: number | null;
  /** Row currently under the pointer as a drop target, or null. */
  overIndex: number | null;
  /** How far the pointer has moved vertically since the drag started, in px.
   *  Apply as `translateY(dragOffsetY)` on the active row so it visibly
   *  follows the pointer instead of just dimming in place. 0 while idle. */
  dragOffsetY: number;
  /** With zones: the zone and index the pointer is over, counted after the dragged row has left. Null idle. */
  drop: ReorderDrop | null;
  /** Spread onto a drop zone (a whole list). A drag over zones lands in the one under the pointer, anywhere in it. */
  zoneProps: (zone: string) => ZoneProps;
  /** Spread onto row `index`. */
  itemProps: (index: number) => { [ITEM_ATTR]: number; ref: (el: HTMLElement | null) => void };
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
  /** Given, and with zones registered, a drop reports the zone and index instead of calling `onReorder`. */
  onDrop?: (from: number, drop: ReorderDrop) => void,
  /** A press on the handle that never passed the movement threshold: a click or a tap, not a drag. */
  onTap?: (index: number) => void,
): ReorderDrag {
  const fromRef = useRef<number | null>(null);
  const startYRef = useRef(0);
  const movedRef = useRef(false);
  const pointerYRef = useRef(0);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const itemsRef = useRef<Map<number, HTMLElement>>(new Map());
  const zonesRef = useRef<Map<string, HTMLElement>>(new Map());
  // The dragged row's rect from the instant before its drag transform was
  // first applied, so nearestItem can still recognise "back where it
  // started" as that row, not as whatever is nearest once it is excluded.
  const activeRectRef = useRef<DOMRect | null>(null);

  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const [drop, setDrop] = useState<ReorderDrop | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);

  const stopAutoScroll = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
  }, []);

  const reset = useCallback(() => {
    fromRef.current = null;
    movedRef.current = false;
    scrollerRef.current = null;
    activeRectRef.current = null;
    stopAutoScroll();
    setActiveIndex(null);
    setOverIndex(null);
    setDrop(null);
    setDragOffsetY(0);
  }, [stopAutoScroll]);

  // One place decides where the pointer is: over a row, and, with zones, over a place to drop.
  const aim = useCallback((y: number) => {
    const from = fromRef.current;
    const active = activeRectRef.current && from !== null ? { index: from, rect: activeRectRef.current } : null;
    setOverIndex(nearestItem(itemsRef.current, y, active));
    if (zonesRef.current.size > 0) setDrop(resolveDrop(zonesRef.current, y, from));
  }, []);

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
      aim(y);
    }
    rafRef.current = requestAnimationFrame(runAutoScroll);
  }, [aim]);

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
          // Captured now, one tick before the drag transform this index
          // triggers can land -- any later and this would snapshot the row
          // already following the pointer instead of where it actually was.
          activeRectRef.current = itemsRef.current.get(fromRef.current)?.getBoundingClientRect() ?? null;
          setActiveIndex(fromRef.current);
          if (rafRef.current === null) rafRef.current = requestAnimationFrame(runAutoScroll);
        }
        setDragOffsetY(event.clientY - startYRef.current);
        aim(event.clientY);
      },

      onPointerUp: (event: ReactPointerEvent<HTMLElement>) => {
        const from = fromRef.current;
        const moved = movedRef.current;
        const active = activeRectRef.current && from !== null ? { index: from, rect: activeRectRef.current } : null;
        const zoned = onDrop !== undefined && zonesRef.current.size > 0;
        const landed = moved && zoned ? resolveDrop(zonesRef.current, event.clientY, from) : null;
        const to = moved && !zoned ? nearestItem(itemsRef.current, event.clientY, active) : null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        reset();
        if (from === null) return;
        if (!moved) {
          onTap?.(from);
          return;
        }
        if (landed) onDrop?.(from, landed);
        else if (to !== null && from !== to) onReorder(from, to);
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
    [aim, onReorder, onDrop, onTap, reset, runAutoScroll],
  );

  const itemProps = useCallback(
    (index: number) => ({
      [ITEM_ATTR]: index,
      ref: (el: HTMLElement | null) => {
        if (el) itemsRef.current.set(index, el);
        else itemsRef.current.delete(index);
      },
    }) as { [ITEM_ATTR]: number; ref: (el: HTMLElement | null) => void },
    [],
  );

  const zoneProps = useCallback(
    (zone: string): ZoneProps => ({
      "data-reorder-zone": zone,
      ref: (el: HTMLElement | null) => {
        if (el) zonesRef.current.set(zone, el);
        else zonesRef.current.delete(zone);
      },
    }),
    [],
  );

  return { activeIndex, overIndex, dragOffsetY, drop, zoneProps, itemProps, handleProps };
}
