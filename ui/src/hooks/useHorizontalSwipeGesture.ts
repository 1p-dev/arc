import { useCallback, useEffect, useRef } from "react";
import type {
  CSSProperties,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  RefObject,
} from "react";

const AXIS_LOCK_PX = 10;
const HORIZONTAL_DOMINANCE = 1.25;
const COMMIT_DISTANCE_PX = 50;

type HorizontalDirection = "left" | "right";

interface ActiveGesture {
  pointerId: number;
  startX: number;
  startY: number;
  target: HTMLElement;
  horizontal: boolean;
}

export interface HorizontalSwipeGestureProps {
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => void;
  onClickCapture: (event: ReactMouseEvent<HTMLElement>) => void;
  style: CSSProperties;
}

function directionDistance(deltaX: number, direction: HorizontalDirection): number {
  return direction === "right" ? deltaX : -deltaX;
}

/**
 * A direction-locked horizontal swipe that leaves vertical scrolling and
 * ordinary taps alone. The caller supplies an accessible button fallback;
 * this hook is only a progressive touch/pen enhancement.
 */
export function useHorizontalSwipeGesture(
  direction: HorizontalDirection,
  onSwipe: () => void,
): HorizontalSwipeGestureProps {
  const activeRef = useRef<ActiveGesture | null>(null);
  const suppressClickRef = useRef(false);

  const reset = useCallback((pointerId?: number) => {
    const active = activeRef.current;
    if (!active || (pointerId !== undefined && pointerId !== active.pointerId)) return;
    if (active.target.hasPointerCapture?.(active.pointerId)) {
      active.target.releasePointerCapture(active.pointerId);
    }
    activeRef.current = null;
  }, []);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    suppressClickRef.current = false;

    // React passes a portal's events up through its React parents, so a touch in a dialog opened from here arrives too.
    // It is the dialog's: taking it for a swipe would close what the dialog hangs on, and the dialog with it.
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;

    // A second contact cancels the first gesture. Pointer Events mark all
    // contacts after the first as non-primary, so multi-touch never commits.
    if (activeRef.current && activeRef.current.pointerId !== event.pointerId) {
      reset();
      return;
    }
    if (
      event.isPrimary === false
      || (event.pointerType !== "touch" && event.pointerType !== "pen")
      || event.button !== 0
    ) {
      return;
    }

    activeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      target: event.currentTarget,
      horizontal: false,
    };
  }, [reset]);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const active = activeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;

    const deltaX = event.clientX - active.startX;
    const deltaY = event.clientY - active.startY;
    const absX = Math.abs(deltaX);
    const absY = Math.abs(deltaY);

    if (!active.horizontal) {
      if (absX < AXIS_LOCK_PX && absY < AXIS_LOCK_PX) return;
      if (absX < absY * HORIZONTAL_DOMINANCE) {
        reset(event.pointerId);
        return;
      }
      if (directionDistance(deltaX, direction) <= 0) {
        suppressClickRef.current = true;
        event.preventDefault();
        reset(event.pointerId);
        return;
      }
      active.horizontal = true;
      suppressClickRef.current = true;
      active.target.setPointerCapture?.(active.pointerId);
    }

    // `touch-action: pan-y pinch-zoom` already leaves the horizontal axis to
    // us. The click-capture guard below also prevents the row where the swipe
    // began from activating after a horizontal drag.
    event.preventDefault();
  }, [direction, reset]);

  const onPointerUp = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const active = activeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;

    const deltaX = event.clientX - active.startX;
    const deltaY = event.clientY - active.startY;
    const shouldCommit = active.horizontal
      && directionDistance(deltaX, direction) >= COMMIT_DISTANCE_PX
      && Math.abs(deltaX) >= Math.abs(deltaY) * HORIZONTAL_DOMINANCE;

    reset(event.pointerId);
    if (!shouldCommit) return;

    event.preventDefault();
    event.stopPropagation();
    onSwipe();
  }, [direction, onSwipe, reset]);

  const onPointerCancel = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    reset(event.pointerId);
  }, [reset]);

  const onLostPointerCapture = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    // Only this element's own capture ending ends the gesture. A touch is
    // captured implicitly to the element it lands on (a row, a link inside
    // the drawer), and taking the capture here on the horizontal lock makes
    // that descendant lose it: its lostpointercapture bubbles up to here
    // with the same pointerId, and reading it as ours dropped every swipe
    // one move after it locked, so the drawer never closed (lane
    // shell-swipe, Chrome with touch).
    if (event.target !== event.currentTarget) return;
    if (activeRef.current?.pointerId === event.pointerId) {
      activeRef.current = null;
    }
  }, []);

  const onClickCapture = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onLostPointerCapture,
    onClickCapture,
    style: { touchAction: "pan-y pinch-zoom" },
  };
}

interface DocumentHorizontalSwipeGestureOptions {
  direction: HorizontalDirection;
  enabled: boolean;
  regionRef: RefObject<HTMLElement | null>;
  onSwipe: () => void;
}

interface EdgeTouch {
  identifier: number;
  startX: number;
  startY: number;
  horizontal: boolean;
}

/** A dialog, wherever it is mounted: a swipe that starts in one belongs to it, not to the page under the region. */
const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"], [aria-modal="true"]';

/** A touch-action that leaves the horizontal pan to the browser; an empty value is the initial `auto`. */
const SIDEWAYS_PAN = /^$|auto|manipulation|pan-x|pan-left|pan-right/;

/**
 * Whether a sideways swipe from `from` belongs to something between it and
 * `page`: an element that keeps sideways moves for its own handlers (a
 * touch-action with no horizontal pan: a slider, a reorder handle, another
 * swipe), or a box that can still scroll sideways the way a finger moving in
 * `direction` scrolls it (a finger moving right scrolls a box back towards
 * its start).
 */
export function handlesSidewaysSwipe(from: Element, page: Element, direction: HorizontalDirection): boolean {
  const view = from.ownerDocument.defaultView;
  if (!view) return false;
  for (let el: Element | null = from; el && el !== page; el = el.parentElement) {
    const style = view.getComputedStyle(el);
    if (!SIDEWAYS_PAN.test(style.touchAction ?? "")) return true;
    if (el.scrollWidth <= el.clientWidth + 1) continue;
    if (style.overflowX !== "auto" && style.overflowX !== "scroll") continue;
    const room = direction === "right" ? el.scrollLeft : el.scrollWidth - el.clientWidth - el.scrollLeft;
    if (room > 1) return true;
  }
  return false;
}

/** The region's top-level box under body (#root in the app): what is outside it is a portal. */
function pageOf(region: Element): Element {
  let el = region;
  while (el.parentElement && el.parentElement !== el.ownerDocument.body) el = el.parentElement;
  return el;
}

/**
 * A swipe that begins inside a visual region, read from touch events on the
 * document, with no element over the page: a tap and a vertical scroll that
 * start in the region reach whatever lies under it, as before.
 *
 * Touch events, not pointer events. The region takes no hits, so the page
 * under it sets the touch's touch-action, which is `auto` for the thread and
 * every page; the browser then takes the horizontal pan for itself (it
 * scrolls nothing, and html's overscroll-behavior keeps it from going back)
 * and ends the pointer stream with `pointercancel` after the first move, so a
 * pointer-based edge swipe never opened the drawer in Chrome. Touch events
 * keep coming through the browser's pan (uncancelable, which a passive reader
 * does not mind), and `touchend` carries where the finger left. A
 * `touch-action: pan-y` region would have kept the pointer stream, but a
 * region that takes hits blocks the taps under it, and a vertical swipe on a
 * fixed region scrolls the root, not the thread (lane shell-swipe, measured
 * in Chrome 153 with touch).
 *
 * The page under the region is the region's own tree under body (#root): a
 * touch on a portal (a menu, a dialog, a card's overlay) or inside any dialog
 * is not over it, and a swipe that something on the way handles itself (see
 * handlesSidewaysSwipe) is that thing's. Every listener is passive, so no
 * scroll ever waits on it.
 */
export function useDocumentHorizontalSwipeGesture({
  direction,
  enabled,
  regionRef,
  onSwipe,
}: DocumentHorizontalSwipeGestureOptions): void {
  useEffect(() => {
    if (!enabled) return;

    let active: EdgeTouch | null = null;

    const own = (list: TouchList): Touch | null => {
      if (!active) return null;
      for (let i = 0; i < list.length; i += 1) {
        const touch = list[i];
        if (touch.identifier === active.identifier) return touch;
      }
      return null;
    };

    const handleTouchStart = (event: TouchEvent) => {
      // A second contact ends the gesture: a pinch or a two-finger scroll is never a swipe.
      if (event.touches.length !== 1) {
        active = null;
        return;
      }
      const touch = event.changedTouches[0];
      const region = regionRef.current;
      const target = event.target instanceof Element ? event.target : null;
      if (!touch || !region || !target) return;

      const box = region.getBoundingClientRect();
      if (
        touch.clientX < box.left
        || touch.clientX > box.right
        || touch.clientY < box.top
        || touch.clientY > box.bottom
      ) {
        return;
      }
      const page = pageOf(region);
      if (!page.contains(target) || target.closest(DIALOG_SELECTOR)) return;
      if (handlesSidewaysSwipe(target, page, direction)) return;

      active = { identifier: touch.identifier, startX: touch.clientX, startY: touch.clientY, horizontal: false };
    };

    const handleTouchMove = (event: TouchEvent) => {
      const touch = own(event.changedTouches);
      if (!active || active.horizontal || !touch) return;
      const deltaX = touch.clientX - active.startX;
      const deltaY = touch.clientY - active.startY;
      const absX = Math.abs(deltaX);
      const absY = Math.abs(deltaY);
      if (absX < AXIS_LOCK_PX && absY < AXIS_LOCK_PX) return;
      // The first clear movement decides: a vertical one is a scroll, a
      // horizontal one the wrong way is not ours. Either lets the gesture go;
      // otherwise it is locked, and the end decides whether it went far enough.
      if (absX < absY * HORIZONTAL_DOMINANCE || directionDistance(deltaX, direction) <= 0) {
        active = null;
        return;
      }
      active.horizontal = true;
    };

    const handleTouchEnd = (event: TouchEvent) => {
      const touch = own(event.changedTouches);
      if (!active || !touch) return;
      const deltaX = touch.clientX - active.startX;
      const deltaY = touch.clientY - active.startY;
      active = null;
      if (
        directionDistance(deltaX, direction) >= COMMIT_DISTANCE_PX
        && Math.abs(deltaX) >= Math.abs(deltaY) * HORIZONTAL_DOMINANCE
      ) {
        onSwipe();
      }
    };

    const handleTouchCancel = () => {
      active = null;
    };

    const options = { capture: true, passive: true } as const;
    document.addEventListener("touchstart", handleTouchStart, options);
    document.addEventListener("touchmove", handleTouchMove, options);
    document.addEventListener("touchend", handleTouchEnd, options);
    document.addEventListener("touchcancel", handleTouchCancel, options);

    return () => {
      document.removeEventListener("touchstart", handleTouchStart, options);
      document.removeEventListener("touchmove", handleTouchMove, options);
      document.removeEventListener("touchend", handleTouchEnd, options);
      document.removeEventListener("touchcancel", handleTouchCancel, options);
    };
  }, [direction, enabled, onSwipe, regionRef]);
}
