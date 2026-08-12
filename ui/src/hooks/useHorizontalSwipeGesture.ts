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

/**
 * Observes a swipe that begins inside a visual region without putting an
 * input-blocking element over the page. Useful for edge gestures where an
 * ordinary tap must continue to reach whatever is underneath the region.
 */
export function useDocumentHorizontalSwipeGesture({
  direction,
  enabled,
  regionRef,
  onSwipe,
}: DocumentHorizontalSwipeGestureOptions): void {
  useEffect(() => {
    if (!enabled) return;

    let active: Omit<ActiveGesture, "target"> | null = null;
    let suppressClick = false;

    const reset = (pointerId?: number) => {
      if (!active || (pointerId !== undefined && active.pointerId !== pointerId)) return;
      active = null;
    };

    const handlePointerDown = (event: PointerEvent) => {
      suppressClick = false;
      if (active && active.pointerId !== event.pointerId) {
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

      const region = regionRef.current?.getBoundingClientRect();
      if (
        !region
        || event.clientX < region.left
        || event.clientX > region.right
        || event.clientY < region.top
        || event.clientY > region.bottom
      ) {
        return;
      }

      active = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        horizontal: false,
      };
    };

    const handlePointerMove = (event: PointerEvent) => {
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
          suppressClick = true;
          event.preventDefault();
          reset(event.pointerId);
          return;
        }
        active.horizontal = true;
        suppressClick = true;
      }

      event.preventDefault();
    };

    const handlePointerUp = (event: PointerEvent) => {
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
    };

    const handlePointerCancel = (event: PointerEvent) => {
      reset(event.pointerId);
    };

    const handleClick = (event: MouseEvent) => {
      if (!suppressClick) return;
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    };

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("pointermove", handlePointerMove, { capture: true, passive: false });
    document.addEventListener("pointerup", handlePointerUp, true);
    document.addEventListener("pointercancel", handlePointerCancel, true);
    document.addEventListener("click", handleClick, true);

    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("pointermove", handlePointerMove, true);
      document.removeEventListener("pointerup", handlePointerUp, true);
      document.removeEventListener("pointercancel", handlePointerCancel, true);
      document.removeEventListener("click", handleClick, true);
    };
  }, [direction, enabled, onSwipe, regionRef]);
}
