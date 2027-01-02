import { useLayoutEffect, useRef, useState } from "react";
import { RAIL_ENTRY_PX, RAIL_GAP_PX, RAIL_STEP_PX } from "./app-rail-measures";
import type { AppRailPresentation } from "./app-rail-types";

/**
 * What scrolls between the fixed head (logo + project entry) and the person's card at the foot:
 * - `"top"`: the bottom zone stays whole and the top zone scrolls above it (or both fit with empty room between them);
 * - `"all"`: in a window too low for that, everything between the project entry and his picture scrolls together.
 */
export type RailScrolls = "top" | "all";

export interface RailHeights {
  /** The rail's room between its fixed head and his picture at the foot. */
  room: number;
  top: number;
  bottom: number;
}

/** Keeps the bottom zone whole while at least two top entries (or all of top if shorter) fit above it. */
export function railScrolls({ room, top, bottom }: RailHeights, presentation: AppRailPresentation = "desktop"): RailScrolls {
  // Not laid out: the desktop's rail on a phone, or a test.
  if (room === 0) return "top";
  const leastTopPx = RAIL_STEP_PX[presentation] + RAIL_ENTRY_PX[presentation];
  const gap = top > 0 && bottom > 0 ? RAIL_GAP_PX[presentation] : 0;
  const overBottom = room - bottom - gap;
  return overBottom < Math.min(top, leastTopPx) ? "all" : "top";
}

/** Measures the rail's parts and says what scrolls. None of the three heights depends on the answer, so it can't flicker. */
export function useRailRoom(presentation: AppRailPresentation = "desktop") {
  const roomRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLUListElement>(null);
  const [scrolls, setScrolls] = useState<RailScrolls>("top");

  // Before the first paint, so that a low window never shows the other rail first.
  useLayoutEffect(() => {
    const [room, top, bottom] = [roomRef.current, topRef.current, bottomRef.current];
    if (!room || !top || !bottom) return;
    const measure = () =>
      setScrolls(railScrolls({ room: room.clientHeight, top: top.offsetHeight, bottom: bottom.offsetHeight }, presentation));
    measure();
    const observer = new ResizeObserver(measure);
    for (const part of [room, top, bottom]) observer.observe(part);
    return () => observer.disconnect();
  }, [presentation]);

  return { scrolls, roomRef, topRef, bottomRef };
}
