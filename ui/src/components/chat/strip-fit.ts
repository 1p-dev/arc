import { useCallback, useLayoutEffect, useRef, useState } from "react";

/**
 * How many faces of the strip above the composer fit its width. The strip is held at its right end and grows
 * leftwards, so with one face too many its left end, the count button, is drawn off a narrow screen.
 */

/** Avatar diameter (px). */
export const AVATAR_PX = 32;
/** The overlap between neighbouring faces at rest, and the gap a face keeps
 *  on each side while it is active. Per item, not `-space-x`, because the
 *  overlap has to change per member and animate: a member's own class beats
 *  nothing a sibling selector sets. Right margins, since the row is reversed. */
export const OVERLAP = { className: "-mr-2", px: -8 };
export const SPACED = { className: "mr-1", px: 4 };

/** The strip's own padding at each end (`px-1.5`): nothing is drawn in it, so it may hang off the screen. */
const STRIP_PAD_PX = 6;

/** The width of these faces side by side, with the "+N" button after them when there is one. */
export function facesWidth(spaced: readonly boolean[], more: boolean): number {
  const gapAfter = (i: number, self: boolean) => (i < 0 ? 0 : self || spaced[i] ? SPACED.px : OVERLAP.px);
  const faces = spaced.reduce((sum, self, i) => sum + AVATAR_PX + gapAfter(i - 1, self), 0);
  return more ? faces + AVATAR_PX + gapAfter(spaced.length - 1, false) : faces;
}

/** How many of the faces, from the first, fit in `room`; never fewer than one. `more(n)`: "+N" shows beside n faces. */
export function facesThatFit(spaced: readonly boolean[], room: number, more: (shown: number) => boolean): number {
  let shown = spaced.length;
  while (shown > 1 && facesWidth(spaced.slice(0, shown), more(shown)) > room) shown -= 1;
  return shown;
}

/**
 * The width the faces may take: what they take now (`drawnRef`, set on each render) plus the free space left of the
 * strip. It does not depend on how many faces are drawn, so fitting them settles in one step. Without a layout (a
 * hidden strip) the last answer stands, and before the first one there is no limit.
 *
 * The layout is read when `key` changes and when a size does, never on every render: the strip stands beside a reply
 * that may be streaming. `key` names the strip's element and what stands in it beside the faces.
 */
export function useFacesRoom(key: string) {
  const stripRef = useRef<HTMLDivElement>(null);
  const drawnRef = useRef(0);
  const [room, setRoom] = useState(Infinity);
  const measure = useCallback(() => {
    const strip = stripRef.current;
    if (strip?.offsetParent) setRoom(strip.offsetLeft + STRIP_PAD_PX + drawnRef.current);
  }, []);
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    measure();
    // The window's width, or the count button growing with its own count.
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    if (strip.parentElement) observer.observe(strip.parentElement);
    return () => observer.disconnect();
  }, [key, measure]);
  return { stripRef, drawnRef, room };
}
