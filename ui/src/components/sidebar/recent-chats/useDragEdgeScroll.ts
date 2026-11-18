import { useEffect, type RefObject } from "react";

/**
 * Edge auto-scroll for the sidebar's chat list while a chat is dragged
 * (1p-dev/arc#39: with more chats than fit, a chat could not be carried to a
 * folder that was off screen).
 *
 * The browser's own drag scroll is not enough. Chromium scrolls the scroller
 * under the pointer only inside a belt of about 20 px at its edge, narrower than
 * one 32 px row and easy to overshoot, and the list is the only thing that
 * scrolls, so a pointer over the title row or the account card scrolls nothing.
 * This adds a wider band with a speed that grows towards the edge, the same in
 * every browser. In the browser's own belt the two add up, which is why the top
 * speed is modest.
 *
 * Not gated on prefers-reduced-motion: the pointer drives the scroll and it
 * moves nothing by itself, and the other drag scroll in ui/ (`useDragIntoOrder`)
 * is not gated either. Elsewhere in ui/, reduced motion only turns a smooth
 * `scrollIntoView` into an instant one.
 */

/** How far into the list, from its top or bottom edge, a pointer starts to scroll it. A row and a half. */
export const EDGE_BAND_PX = 48;
/** The speed at the edge itself, in px per second: 8 px a frame at 60 Hz. */
export const EDGE_MAX_SPEED_PX_PER_S = 480;
/** A frame this long is a throttled tab coming back, not a pointer held still: cap what it scrolls. */
const MAX_FRAME_MS = 64;

export interface ScrollEdges {
  top: number;
  bottom: number;
}

/** 0 outside the band, 1 at the edge or beyond it, and `distance` is how far inside the edge the pointer is. */
function depthInto(distance: number, band: number): number {
  // A pointer past the edge (over the title row or the account card) keeps the full speed, up to one band out.
  if (distance >= band || distance < -band) return 0;
  return Math.min(1, (band - distance) / band);
}

/**
 * The scroll speed for a pointer at viewport `pointerY` over a list whose box runs from `edges.top` to
 * `edges.bottom`: px per second, negative to scroll up, 0 outside both bands. The speed grows with the square of
 * how deep the pointer is in the band, so its outer half barely moves the list (a folder near the edge can still be
 * aimed at) and the edge itself is fast.
 */
export function edgeScrollSpeed(
  pointerY: number,
  edges: ScrollEdges,
  band: number = EDGE_BAND_PX,
  maxSpeed: number = EDGE_MAX_SPEED_PX_PER_S,
): number {
  if (!Number.isFinite(pointerY)) return 0;
  const up = depthInto(pointerY - edges.top, band);
  const down = depthInto(edges.bottom - pointerY, band);
  if (up === 0 && down === 0) return 0;
  return up >= down ? -maxSpeed * up * up : maxSpeed * down * down;
}

/**
 * While `active` (a chat is being dragged), scroll `scrollRef` when the pointer is in a band at its top or bottom
 * edge, one `requestAnimationFrame` loop that runs only while the pointer is in a band. It stops when the pointer
 * leaves the band, on drop and on dragend, and when `active` turns false or the list unmounts. Listens on the
 * document, in the capture phase and never preventing the default, so it neither misses a drag whose target stops
 * propagation nor changes where a chat can be dropped.
 */
export function useDragEdgeScroll(scrollRef: RefObject<HTMLElement | null>, active: boolean): void {
  useEffect(() => {
    if (!active) return undefined;
    let speed = 0;
    let frame: number | null = null;
    let lastFrameAt: number | null = null;
    // Chrome writes scrollTop in whole pixels, so a slow speed (under 60 px a second is under a pixel a frame) would
    // never move the list if each frame's share were written on its own: the remainder carries to the next frame.
    let carry = 0;

    const stop = () => {
      speed = 0;
      carry = 0;
      lastFrameAt = null;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    };
    const step = (now: number) => {
      frame = null;
      const list = scrollRef.current;
      if (!list || speed === 0) {
        stop();
        return;
      }
      if (lastFrameAt !== null) {
        carry += (speed * Math.min(now - lastFrameAt, MAX_FRAME_MS)) / 1000;
        const whole = Math.trunc(carry);
        if (whole !== 0) {
          carry -= whole;
          list.scrollTop += whole;
        }
      }
      lastFrameAt = now;
      frame = requestAnimationFrame(step);
    };
    const onDragOver = (event: DragEvent) => {
      const list = scrollRef.current;
      if (!list) return;
      const box = list.getBoundingClientRect();
      // Only the list's own column: a pointer over the page beside the sidebar is not asking it to scroll.
      const inColumn = event.clientX >= box.left && event.clientX <= box.right;
      speed = inColumn ? edgeScrollSpeed(event.clientY, box) : 0;
      if (speed === 0) stop();
      else if (frame === null) frame = requestAnimationFrame(step);
    };

    document.addEventListener("dragover", onDragOver, true);
    document.addEventListener("dragend", stop, true);
    document.addEventListener("drop", stop, true);
    return () => {
      document.removeEventListener("dragover", onDragOver, true);
      document.removeEventListener("dragend", stop, true);
      document.removeEventListener("drop", stop, true);
      stop();
    };
  }, [scrollRef, active]);
}
