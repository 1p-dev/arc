import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent, type RefObject } from "react";
import { scrollParentOf } from "@/hooks/reorder-drag-geometry";
import { RAIL_ENTRY_PX, RAIL_STEP_PX } from "./app-rail-measures";
import { canMoveEntry, moveChange, withMove, type AppRailChange } from "./app-rail-order";
import { appRailEntryKey, type AppRailEntry, type AppRailGroups, type AppRailPresentation, type AppRailZone } from "./app-rail-types";

/** How far the mouse goes before a press is a drag. */
const THRESHOLD_PX = 5;
/** How near the edge of the scrolling zone the list follows, how far per frame, and the dwell at the lower edge. */
const SCROLL_EDGE_PX = 40;
const SCROLL_STEP_PX = 8;
const BOTTOM_SCROLL_DWELL_MS = 220;

export interface RailDragGeometry {
  /** Top edge of the first movable entry in the top zone (viewport Y). */
  topStart: number;
  /** Bottom edge of the top zone content (including `+`, clamped to top scroller viewport bottom). */
  topEnd: number;
  /** Top edge of the bottom zone (first bottom movable entry, or Settings/foot top when bottom has none). */
  bottomStart: number;
  /** Pointer Y at pointerdown (adjusted for scroll delta when staying in the same scroller). */
  startY: number;
}

export interface RailDragRefs {
  navRef: RefObject<HTMLElement | null>;
  roomRef: RefObject<HTMLDivElement | null>;
  topScrollerRef: RefObject<HTMLDivElement | null>;
  topListRef: RefObject<HTMLUListElement | null>;
  bottomListRef: RefObject<HTMLUListElement | null>;
}

interface Press {
  key: string;
  entry: AppRailEntry;
  sourceZone: AppRailZone;
  startY: number;
  grabOffsetY: number;
  y: number;
  scroller: HTMLElement | null;
  startScroll: number;
  bottomEdgeSince: number | null;
  dragging: boolean;
}

export interface RailDragPreview {
  change: AppRailChange | null;
  shifts: ReadonlyMap<string, number>;
  plusShift: number;
  bottomGrowing: boolean;
}

/**
 * The change that letting go at `pointerY` would make across both zones, and how far every other entry (plus the `+`
 * button) shifts until then. The top zone fills downwards from its top; the bottom zone stands on Settings and fills
 * upwards, so an entry added there pushes entries above it up and leaves entries below it resting on Settings.
 */
export function railDragPreview(
  groups: AppRailGroups,
  entry: AppRailEntry,
  pointerY: number,
  geometry: RailDragGeometry,
  presentation: AppRailPresentation = "desktop",
): RailDragPreview {
  const stepPx = RAIL_STEP_PX[presentation];
  const entryPx = RAIL_ENTRY_PX[presentation];
  const entryKey = appRailEntryKey(entry);
  const topMovable = groups.top.filter(canMoveEntry);
  const bottomMovable = groups.bottom.filter(canMoveEntry);
  const fromTop = topMovable.findIndex((candidate) => appRailEntryKey(candidate) === entryKey);
  const fromBottom = fromTop >= 0 ? -1 : bottomMovable.findIndex((candidate) => appRailEntryKey(candidate) === entryKey);
  if (fromTop < 0 && fromBottom < 0) {
    return { change: null, shifts: new Map(), plusShift: 0, bottomGrowing: false };
  }
  const sourceZone: AppRailZone = fromTop >= 0 ? "top" : "bottom";
  const sourceIndex = fromTop >= 0 ? fromTop : fromBottom;

  const midpoint = (geometry.topEnd + geometry.bottomStart) / 2;
  const targetZone: AppRailZone = pointerY < midpoint ? "top" : "bottom";

  let targetIndex: number;
  if (targetZone === sourceZone) {
    const othersLen = (targetZone === "top" ? topMovable.length : bottomMovable.length) - 1;
    targetIndex = Math.max(0, Math.min(sourceIndex + Math.round((pointerY - geometry.startY) / stepPx), othersLen));
  } else {
    const othersLen = targetZone === "top" ? topMovable.length : bottomMovable.length;
    const zoneStart = targetZone === "top" ? geometry.topStart : geometry.bottomStart;
    const raw = Math.floor((pointerY - (zoneStart + entryPx / 2)) / stepPx) + 1;
    targetIndex = Math.max(0, Math.min(raw, othersLen));
  }

  const change = moveChange(groups, entry, targetZone, targetIndex);
  const after = change ? withMove(groups, change) : groups;
  const afterTop = after.top.filter(canMoveEntry);
  const afterBottom = after.bottom.filter(canMoveEntry);
  const shifts = new Map<string, number>();

  topMovable.forEach((other, index) => {
    const key = appRailEntryKey(other);
    if (key === entryKey) return;
    const next = afterTop.findIndex((candidate) => appRailEntryKey(candidate) === key);
    shifts.set(key, (next - index) * stepPx);
  });
  const bottomDelta = afterBottom.length - bottomMovable.length;
  bottomMovable.forEach((other, index) => {
    const key = appRailEntryKey(other);
    if (key === entryKey) return;
    const next = afterBottom.findIndex((candidate) => appRailEntryKey(candidate) === key);
    shifts.set(key, (next - index - bottomDelta) * stepPx);
  });

  return {
    change,
    shifts,
    plusShift: (afterTop.length - topMovable.length) * stepPx,
    bottomGrowing: bottomDelta > 0,
  };
}

function measureDrag(
  held: Press,
  refs: RailDragRefs,
  groups: AppRailGroups,
  presentation: AppRailPresentation,
): { geometry: RailDragGeometry; overlayTop: number } {
  const stepPx = RAIL_STEP_PX[presentation];
  const navRect = refs.navRef.current?.getBoundingClientRect();
  const roomRect = refs.roomRef.current?.getBoundingClientRect();
  const topScroller = refs.topScrollerRef.current;
  const topScrollerRect = topScroller?.hasAttribute("data-app-rail-scroller") ? topScroller.getBoundingClientRect() : undefined;
  const topRect = refs.topListRef.current?.getBoundingClientRect();
  const bottomRect = refs.bottomListRef.current?.getBoundingClientRect();
  const hasLayout = Boolean(navRect?.height || topRect?.height || bottomRect?.height);
  const scrollDelta = held.scroller ? held.scroller.scrollTop - held.startScroll : 0;

  if (!hasLayout) {
    // Unlaid-out jsdom fallback: stay in the source zone using plain pointer delta.
    const far = 10_000;
    const geometry: RailDragGeometry =
      held.sourceZone === "top"
        ? { topStart: held.startY, topEnd: held.startY + far, bottomStart: held.startY + far, startY: held.startY - scrollDelta }
        : { topStart: held.startY - far, topEnd: held.startY - far, bottomStart: held.startY, startY: held.startY - scrollDelta };
    return { geometry, overlayTop: 0 };
  }

  const topStart = topRect ? topRect.top : (roomRect?.top ?? navRect?.top ?? 0);
  const topViewportTop = topScrollerRect?.height ? topScrollerRect.top : (roomRect?.top ?? topStart);
  const topViewportBottom = topScrollerRect?.height ? topScrollerRect.bottom : (roomRect?.bottom ?? topRect?.bottom ?? topStart);
  const topEnd = topRect ? Math.min(topRect.bottom, topViewportBottom) : topViewportBottom;
  const bottomStart = bottomRect ? bottomRect.top : (roomRect?.bottom ?? topEnd);
  const maxViewportTop = Math.max(topViewportTop, bottomStart + (groups.bottom.filter(canMoveEntry).length - 1) * stepPx);
  const clampedTop = Math.max(topViewportTop, Math.min(held.y - held.grabOffsetY, maxViewportTop));
  const overlayTop = navRect ? clampedTop - navRect.top : clampedTop;

  return { geometry: { topStart, topEnd, bottomStart, startY: held.startY - scrollDelta }, overlayTop };
}

/**
 * Dragging an entry within its zone or across the two zones, with a mouse. A finger scrolls the rail and its long
 * press opens the entry's menu, where Move up, Move down and Move to top/bottom do the same, so nothing here answers
 * to touch. The lifted icon is returned as `overlay` so `AppRail` draws it above both zones, unclipped by the top
 * zone's scroller.
 */
export function useRailDrag(
  groups: AppRailGroups,
  refs: RailDragRefs,
  onMove: ((change: AppRailChange) => void) | undefined,
  presentation: AppRailPresentation = "desktop",
) {
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const press = useRef<Press | null>(null);
  const swallowClick = useRef(false);
  /** Given up with Escape, while the button is still down. */
  const givenUp = useRef(false);
  const frame = useRef<number | null>(null);
  const [drag, setDrag] = useState<{
    key: string;
    entry: AppRailEntry;
    top: number;
    shifts: ReadonlyMap<string, number>;
    plusShift: number;
    bottomGrowing: boolean;
  } | null>(null);

  const draw = useCallback(
    (held: Press) => {
      const current = groupsRef.current;
      const { geometry, overlayTop } = measureDrag(held, refs, current, presentation);
      const preview = railDragPreview(current, held.entry, held.y, geometry, presentation);
      setDrag({
        key: held.key,
        entry: held.entry,
        top: overlayTop,
        shifts: preview.shifts,
        plusShift: preview.plusShift,
        bottomGrowing: preview.bottomGrowing,
      });
    },
    [presentation, refs],
  );

  const end = useCallback(() => {
    press.current = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    setDrag(null);
  }, []);
  useEffect(() => () => { if (frame.current !== null) cancelAnimationFrame(frame.current); }, []);

  // End an active drag if saving becomes unavailable (connection drop) or the lifted entry leaves its source zone.
  const canDrag = Boolean(onMove);
  useEffect(() => {
    const held = press.current;
    if (!held) return;
    const source = held.sourceZone === "top" ? groups.top : groups.bottom;
    const stillInSource = source.some((entry) => canMoveEntry(entry) && appRailEntryKey(entry) === held.key);
    if (!canDrag || !stillInSource) end();
  }, [canDrag, end, groups.bottom, groups.top]);

  const follow = useCallback(() => {
    const held = press.current;
    if (!held?.dragging) return;
    const topScroller = refs.topScrollerRef.current;
    const isTopScroller = Boolean(topScroller && topScroller.hasAttribute("data-app-rail-scroller"));
    const scroller = isTopScroller ? topScroller : held.scroller;
    if (scroller && scroller.scrollHeight > scroller.clientHeight + 1) {
      const view = scroller.getBoundingClientRect();
      const hasMoreBelow = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 1;
      let step = 0;
      if (held.y < view.top + SCROLL_EDGE_PX) {
        held.bottomEdgeSince = null;
        if (scroller.scrollTop > 0) step = -SCROLL_STEP_PX;
      } else if (held.y > view.bottom - SCROLL_EDGE_PX && held.y <= view.bottom && hasMoreBelow) {
        // Pause briefly near the top zone's lower edge so dragging straight through to the bottom zone never scrolls it away.
        if (!isTopScroller) {
          step = SCROLL_STEP_PX;
        } else {
          const now = performance.now();
          if (held.bottomEdgeSince === null) held.bottomEdgeSince = now;
          else if (now - held.bottomEdgeSince >= BOTTOM_SCROLL_DWELL_MS) step = SCROLL_STEP_PX;
        }
      } else {
        held.bottomEdgeSince = null;
      }
      if (step !== 0) {
        const before = scroller.scrollTop;
        scroller.scrollTop += step;
        if (scroller.scrollTop !== before) draw(held);
      }
    }
    frame.current = requestAnimationFrame(follow);
  }, [draw, refs]);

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

  const dragProps = (entry: AppRailEntry, sourceZone: AppRailZone) => {
    if (!onMove || !canMoveEntry(entry)) return {};
    return {
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        swallowClick.current = false;
        givenUp.current = false;
        // React hands on presses from what the entry opened too, and there the mouse marks text or picks a row.
        if (!(event.target instanceof Node && event.currentTarget.contains(event.target))) return;
        if (event.pointerType !== "mouse" || event.button !== 0 || event.ctrlKey) return;
        const scroller = scrollParentOf(event.currentTarget);
        const rect = event.currentTarget.getBoundingClientRect();
        const grabOffsetY = rect.height > 0 ? event.clientY - rect.top : RAIL_ENTRY_PX[presentation] / 2;
        press.current = {
          key: appRailEntryKey(entry),
          entry,
          sourceZone,
          startY: event.clientY,
          grabOffsetY,
          y: event.clientY,
          scroller,
          startScroll: scroller?.scrollTop ?? 0,
          bottomEdgeSince: null,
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
        const current = groupsRef.current;
        const { geometry } = measureDrag(held, refs, current, presentation);
        const { change } = railDragPreview(current, held.entry, held.y, geometry, presentation);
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

  /** How an entry's place is drawn during a drag. The lifted entry hides in place while `overlay` draws it above both zones. */
  const placeProps = (key: string): { style?: CSSProperties; className?: string; "data-lifted"?: "" } => {
    if (!drag) return {};
    if (drag.key === key) return { className: "opacity-0", "data-lifted": "" };
    return {
      style: { transform: `translateY(${drag.shifts.get(key) ?? 0}px)` },
      className: "transition-transform duration-150 motion-reduce:transition-none",
    };
  };

  const plusStyle: CSSProperties | undefined = drag ? { transform: `translateY(${drag.plusShift}px)` } : undefined;
  const overlay = drag ? { entry: drag.entry, top: drag.top } : null;
  const bottomGrowing = drag?.bottomGrowing ?? false;

  return { dragging, overlay, plusStyle, bottomGrowing, dragProps, placeProps };
}
