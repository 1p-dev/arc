import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent } from "react";
import { scrollParentOf } from "@/hooks/reorder-drag-geometry";
import { RAIL_STEP_PX } from "./app-rail-measures";
import { canMoveEntry, moveChange, withMove, type AppRailChange } from "./app-rail-order";
import { appRailEntryKey, type AppRailEntry } from "./app-rail-types";

/** How far the mouse goes before a press is a drag. */
const THRESHOLD_PX = 5;
/** How near the edge of the scrolling group the group follows, and how far it goes in a frame. */
const SCROLL_EDGE_PX = 40;
const SCROLL_STEP_PX = 8;

interface Press {
  key: string;
  entry: AppRailEntry;
  group: AppRailEntry[];
  startY: number;
  y: number;
  scroller: HTMLElement | null;
  startScroll: number;
  dragging: boolean;
}

/** The change that letting go at `offset` px from its place would make, and how far every entry stands from its own place until then. */
export function railDragPreview(group: readonly AppRailEntry[], entry: AppRailEntry, offset: number) {
  const from = group.indexOf(entry);
  const to = Math.max(0, Math.min(from + Math.round(offset / RAIL_STEP_PX), group.length - 1));
  const passed = group.filter((other) => other !== entry).slice(0, to);
  const change = moveChange(group, entry, passed.filter(canMoveEntry).length);
  const after = change ? withMove({ top: [...group], middle: [], bottom: [] }, change).top : group;
  const shifts = new Map(group.map((other, place) => [appRailEntryKey(other), (after.indexOf(other) - place) * RAIL_STEP_PX]));
  const held = Math.max(-from * RAIL_STEP_PX, Math.min(offset, (group.length - 1 - from) * RAIL_STEP_PX));
  return { change, shifts: shifts.set(appRailEntryKey(entry), held) };
}

/**
 * Dragging an entry up or down in its group, with a mouse. A finger scrolls the rail and its long press opens the
 * entry's menu, where Move up and Move down do the same, so nothing here answers to touch. Every entry is the same
 * height, so places are counted and not measured.
 *
 * `useReorderDrag` is for lists with a handle, which it also drags by touch; here the whole entry is held, and a press
 * that goes nowhere has to stay a press.
 */
export function useRailDrag(onMove: ((change: AppRailChange) => void) | undefined) {
  const press = useRef<Press | null>(null);
  const swallowClick = useRef(false);
  /** Given up with Escape, while the button is still down. */
  const givenUp = useRef(false);
  const frame = useRef<number | null>(null);
  const [drag, setDrag] = useState<{ key: string; shifts: ReadonlyMap<string, number> } | null>(null);

  const offsetOf = (held: Press) => held.y - held.startY + (held.scroller ? held.scroller.scrollTop - held.startScroll : 0);
  const draw = useCallback((held: Press) => {
    setDrag({ key: held.key, shifts: railDragPreview(held.group, held.entry, offsetOf(held)).shifts });
  }, []);

  const end = useCallback(() => {
    press.current = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    setDrag(null);
  }, []);
  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
  }, []);

  const follow = useCallback(() => {
    const held = press.current;
    if (!held?.dragging || !held.scroller) return;
    const view = held.scroller.getBoundingClientRect();
    const stickyTop = Number(held.scroller.dataset.appRailStickyTop) || 0;
    const step =
      held.y < view.top + stickyTop + SCROLL_EDGE_PX
        ? -SCROLL_STEP_PX
        : held.y > view.bottom - SCROLL_EDGE_PX
          ? SCROLL_STEP_PX
          : 0;
    const before = held.scroller.scrollTop;
    held.scroller.scrollTop += step;
    if (held.scroller.scrollTop !== before) draw(held);
    frame.current = requestAnimationFrame(follow);
  }, [draw]);

  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      givenUp.current = true;
      end();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [dragging, end]);

  const dragProps = (entry: AppRailEntry, group: AppRailEntry[]) => {
    if (!onMove || !canMoveEntry(entry)) return {};
    return {
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        swallowClick.current = false;
        givenUp.current = false;
        // React hands on presses from what the entry opened too, and there the mouse marks text or picks a row.
        if (!(event.target instanceof Node && event.currentTarget.contains(event.target))) return;
        if (event.pointerType !== "mouse" || event.button !== 0 || event.ctrlKey) return;
        const scroller = scrollParentOf(event.currentTarget);
        press.current = {
          key: appRailEntryKey(entry),
          entry,
          group,
          startY: event.clientY,
          y: event.clientY,
          scroller,
          startScroll: scroller?.scrollTop ?? 0,
          dragging: false,
        };
      },
      onPointerMove: (event: PointerEvent<HTMLElement>) => {
        const held = press.current;
        if (!held) return;
        // Let go where this page could not hear it.
        if (event.buttons === 0) return end();
        held.y = event.clientY;
        if (!held.dragging) {
          if (Math.abs(held.y - held.startY) < THRESHOLD_PX) return;
          held.dragging = true;
          if (held.scroller && event.currentTarget.hasAttribute("data-app-rail-sticky") && held.scroller.scrollTop > 0) {
            held.scroller.scrollTop = 0;
            held.startScroll = 0;
          }
          // Only now: a captured press would click the place on the rail and not the entry in it.
          event.currentTarget.setPointerCapture?.(event.pointerId);
          frame.current = requestAnimationFrame(follow);
        }
        draw(held);
      },
      onPointerUp: () => {
        const held = press.current;
        end();
        if (held?.dragging || givenUp.current) {
          // The click that follows letting go is not a press on the entry.
          swallowClick.current = true;
          setTimeout(() => { swallowClick.current = false; }, 0);
        }
        givenUp.current = false;
        if (!held?.dragging) return;
        const { change } = railDragPreview(held.group, held.entry, offsetOf(held));
        if (change) onMove(change);
      },
      onPointerCancel: end,
      onClickCapture: (event: MouseEvent) => {
        if (!swallowClick.current) return;
        swallowClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      },
    };
  };

  /** How an entry's place is drawn during a drag. The others glide only then: once dropped, they stand in their new places. */
  const placeProps = (key: string): { style?: CSSProperties; className?: string; "data-lifted"?: "" } => {
    if (!drag) return {};
    const style = { transform: `translateY(${drag.shifts.get(key) ?? 0}px)` };
    if (drag.key === key) return { style, className: "relative z-20", "data-lifted": "" };
    return { style, className: "transition-transform duration-150 motion-reduce:transition-none" };
  };

  return { dragProps, placeProps };
}
