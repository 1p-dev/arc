// Shared "press anywhere on a surface to toggle/close it" interaction, used by
// long teammate cards (`ShowMoreClamp.tsx`) and the open steps panel
// (`ProgressLog.tsx`). Interactive descendants (links, buttons, openable rows,
// inputs, scrollbars), text-selection drags, and scrolling swipes keep their
// own jobs and never trigger the surface press.

import { useEffect, useRef, type RefObject } from "react";
import { scrollerOf } from "@/lib/keep-in-place";

/** A press on one of these inside the surface is its own, never the surface's toggle or close. */
export const SURFACE_OWN_PRESS =
  "a, button, input, textarea, select, summary, label, [role='button'], [role='link'], [role='scrollbar'], [data-overlay-scrollbar], [contenteditable='true'], [data-surface-press='ignore']";

/** Pointer movement beyond this (in CSS pixels) is a drag or swipe, never a click/tap. */
const DRAG_THRESHOLD_PX = 8;
/** Scroll delta beyond this (in CSS pixels) means a swipe/drag scrolled instead of tapping. */
const SCROLL_THRESHOLD_PX = 2;

type ScrollSnapshot = {
  el: HTMLElement;
  top: number;
  left: number;
};

type PendingPress = {
  x: number;
  y: number;
  moved: boolean;
  ignored: boolean;
  scrolls: ScrollSnapshot[];
};

/** True when `target` lies inside an interactive control within `surface`. */
export function isOwnPressTarget(target: EventTarget | null, surface: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  const hit = target.closest(SURFACE_OWN_PRESS);
  return hit !== null && hit !== surface && surface.contains(hit);
}

/** True when the pointer coordinates land on a native scrollbar track of `target` or an ancestor inside `boundary`. */
export function isNativeScrollbarHit(
  target: EventTarget | null,
  clientX: number,
  clientY: number,
  boundary: HTMLElement,
): boolean {
  for (let el = target instanceof HTMLElement ? target : null; el; el = el === boundary ? null : el.parentElement) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      if (el === boundary) break;
      continue;
    }
    const style = getComputedStyle(el);
    const borderLeft = Number.parseFloat(style.borderLeftWidth) || 0;
    const borderRight = Number.parseFloat(style.borderRightWidth) || 0;
    const borderTop = Number.parseFloat(style.borderTopWidth) || 0;
    const borderBottom = Number.parseFloat(style.borderBottomWidth) || 0;

    const vBarWidth = el.offsetWidth - el.clientWidth - borderLeft - borderRight;
    if (vBarWidth > 1 && (style.overflowY === "auto" || style.overflowY === "scroll")) {
      const rtlBar = el.clientLeft - borderLeft > 1;
      if (rtlBar ? clientX < rect.left + el.clientLeft : clientX >= rect.left + el.clientLeft + el.clientWidth) {
        return true;
      }
    }

    const hBarHeight = el.offsetHeight - el.clientHeight - borderTop - borderBottom;
    if (hBarHeight > 1 && (style.overflowX === "auto" || style.overflowX === "scroll")) {
      if (clientY >= rect.top + el.clientTop + el.clientHeight) {
        return true;
      }
    }

    if (el === boundary) break;
  }
  return false;
}

function captureScrollPositions(target: EventTarget | null, surface: HTMLElement): ScrollSnapshot[] {
  const seen = new Set<HTMLElement>();
  const snapshots: ScrollSnapshot[] = [];
  const add = (el: HTMLElement | null) => {
    if (!el || seen.has(el)) return;
    seen.add(el);
    snapshots.push({ el, top: el.scrollTop, left: el.scrollLeft });
  };

  for (let el = target instanceof HTMLElement ? target : null; el; el = el === surface ? null : el.parentElement) {
    if (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1) add(el);
    if (el === surface) break;
  }
  add(scrollerOf(surface));
  const docScroller = document.scrollingElement;
  if (docScroller instanceof HTMLElement) add(docScroller);
  return snapshots;
}

function didScroll(snapshots: readonly ScrollSnapshot[]): boolean {
  return snapshots.some(
    ({ el, top, left }) =>
      Math.abs(el.scrollTop - top) > SCROLL_THRESHOLD_PX ||
      Math.abs(el.scrollLeft - left) > SCROLL_THRESHOLD_PX,
  );
}

/**
 * Turns a clean primary click/tap anywhere on a surface into `onPress`, while
 * leaving links, buttons, openable controls, scrollbars, text selection drags
 * and scrolling swipes untouched.
 */
export function useSurfacePress({
  surfaceRef,
  fallbackRef,
  enabled,
  onPress,
}: {
  surfaceRef?: RefObject<HTMLElement | null>;
  fallbackRef?: RefObject<HTMLElement | null>;
  enabled: boolean;
  onPress: () => void;
}): void {
  const onPressRef = useRef(onPress);
  onPressRef.current = onPress;

  useEffect(() => {
    const surface = surfaceRef?.current ?? fallbackRef?.current;
    if (!surface || !enabled) return;

    let pending: PendingPress | null = null;

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) {
        pending = null;
        return;
      }
      pending = {
        x: event.clientX,
        y: event.clientY,
        moved: false,
        ignored:
          isOwnPressTarget(event.target, surface) ||
          isNativeScrollbarHit(event.target, event.clientX, event.clientY, surface),
        scrolls: captureScrollPositions(event.target, surface),
      };
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!pending || pending.moved) return;
      if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > DRAG_THRESHOLD_PX) {
        pending.moved = true;
      }
    };

    const onPointerCancel = () => {
      pending = null;
    };

    const onClick = (event: MouseEvent) => {
      const started = pending;
      pending = null;
      if (event.button !== 0 || event.defaultPrevented) return;
      if (isOwnPressTarget(event.target, surface)) return;
      if (isNativeScrollbarHit(event.target, event.clientX, event.clientY, surface)) return;
      if ((window.getSelection?.()?.toString() ?? "") !== "") return;
      if (started) {
        if (started.ignored || started.moved) return;
        if (Math.hypot(event.clientX - started.x, event.clientY - started.y) > DRAG_THRESHOLD_PX) return;
        if (didScroll(started.scrolls)) return;
      }
      onPressRef.current();
    };

    const previousCursor = surface.style.cursor;
    surface.style.cursor = "pointer";
    surface.addEventListener("pointerdown", onPointerDown);
    surface.addEventListener("pointermove", onPointerMove, { passive: true });
    surface.addEventListener("pointercancel", onPointerCancel);
    surface.addEventListener("click", onClick);
    return () => {
      surface.removeEventListener("pointerdown", onPointerDown);
      surface.removeEventListener("pointermove", onPointerMove);
      surface.removeEventListener("pointercancel", onPointerCancel);
      surface.removeEventListener("click", onClick);
      surface.style.cursor = previousCursor;
    };
  }, [surfaceRef, fallbackRef, enabled]);
}
