import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * The new-chat page's notices (components/chat-home/notices/HomeNotices.tsx)
 * sit in the empty space above the centred greeting, midway between the top of
 * the page and the greeting, so they never push the greeting or the composer.
 * Thread draws a layer over that space and hands it out through
 * HomeNoticesSlotContext; the notices portal into it.
 *
 * Below this much room (a phone, a short window) the layer is not handed out,
 * and the notices stay in the greeting's column, above it.
 */
export const MIN_HOME_NOTICE_ROOM_PX = 72;

/**
 * The height of the space above the thread's transcript region while the page
 * is centred: the region's distance from the top of the thread's stage, its
 * offset parent. 0 when not centred.
 */
export function useRoomAboveTranscript(regionRef: RefObject<HTMLElement | null>, centred: boolean): number {
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    const region = regionRef.current;
    if (!centred || !region) {
      setRoom(0);
      return;
    }
    const measure = () => setRoom(Math.max(0, region.offsetTop));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(region);
    if (region.parentElement) observer.observe(region.parentElement);
    return () => observer.disconnect();
  }, [regionRef, centred]);
  return room;
}
