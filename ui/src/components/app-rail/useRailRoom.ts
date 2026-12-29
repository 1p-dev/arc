import { useLayoutEffect, useRef, useState } from "react";
import { RAIL_DIVIDER_PX, RAIL_ENTRY_PX, RAIL_STEP_PX } from "./app-rail-measures";

/**
 * What scrolls on the rail: its middle, between a top and a foot that stand still; in a low window the top together with
 * the middle, over the foot; in one with no room for even that, the whole rail.
 */
export type RailScrolls = "middle" | "top-and-middle" | "all";

export interface RailHeights {
  /** The rail's room, without the sidebar icon's at its top. */
  room: number;
  top: number;
  middle: number;
  foot: number;
}

/** With less of the middle in sight than two entries, or all of it when it is shorter, the top gives way. */
const LEAST_MIDDLE_PX = RAIL_STEP_PX + RAIL_ENTRY_PX;

/** The foot goes first: the person's card is the only way to Admin and to Log out, so it is never cut off. */
export function railScrolls({ room, top, middle, foot }: RailHeights): RailScrolls {
  // Not laid out: the desktop's rail on a phone, or a test.
  if (room === 0) return "middle";
  const overFoot = room - foot - RAIL_DIVIDER_PX;
  if (overFoot < RAIL_ENTRY_PX) return "all";
  return overFoot - top - RAIL_DIVIDER_PX < Math.min(middle, LEAST_MIDDLE_PX) ? "top-and-middle" : "middle";
}

/** Measures the rail's parts and says what scrolls. None of the four heights depends on the answer, so it can't flicker. */
export function useRailRoom() {
  const roomRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLUListElement>(null);
  const middleRef = useRef<HTMLDivElement>(null);
  const footRef = useRef<HTMLUListElement>(null);
  const [scrolls, setScrolls] = useState<RailScrolls>("middle");

  // Before the first paint, so that a low window never shows the other rail first.
  useLayoutEffect(() => {
    const [room, top, middle, foot] = [roomRef.current, topRef.current, middleRef.current, footRef.current];
    if (!room || !top || !middle || !foot) return;
    const measure = () =>
      setScrolls(railScrolls({ room: room.clientHeight, top: top.offsetHeight, middle: middle.offsetHeight, foot: foot.offsetHeight }));
    measure();
    const observer = new ResizeObserver(measure);
    for (const part of [room, top, middle, foot]) observer.observe(part);
    return () => observer.disconnect();
  }, []);

  return { scrolls, roomRef, topRef, middleRef, footRef };
}
