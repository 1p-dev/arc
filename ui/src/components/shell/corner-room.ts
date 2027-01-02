import { useLayoutEffect, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { SIDEKICK_WINDOW_STATE_EVENT, readSidekickCaptionRightPx } from "@/lib/sidekick-desktop-window";
import type { CornerWidget } from "./corner-items";

/**
 * Whether the full status corner has its room in the page column beside the page's own buttons at the top left (a
 * chat's information and actions, the new-chat page's gear). Where it has not, the corner is the bell alone, as beside
 * tabs, so it never lies over those buttons or reaches past the column over the chat list.
 *
 * What it needs is reckoned from the chosen widgets and not measured from what is drawn: the figures arrive one by one
 * while the page loads, and running agents and jobs come and go, and none of that may change the corner's form. Only the
 * column is measured, which the corner has no part in, so the two can't take turns. `e2e/shell-corner-room.spec.ts` holds
 * the numbers against the real thing.
 */

/** A readout's segment with a two-digit figure, and what its muted suffix adds where that shows (`SegmentDim`). */
const READOUT_PX: Record<string, { figure: number; suffix: number }> = {
  running: { figure: 100, suffix: 0 },
  tokens: { figure: 58, suffix: 24 },
  // Its longest suffix is "alerts".
  providers: { figure: 63, suffix: 34 },
  resources: { figure: 92, suffix: 33 },
  jobs: { figure: 68, suffix: 34 },
  scheduled: { figure: 62, suffix: 64 },
};
/** A readout this file doesn't know: one an agent registered. */
const OTHER_READOUT_PX = { figure: 100, suffix: 0 };

const GAP_PX = 8;
const ROUND_PX = 32;
/** Search and the tabs' toggle, each with the gap before the next; the 24px chevron; the 12px inset. */
const ALWAYS_PX = 2 * (ROUND_PX + GAP_PX) + 24 + 12;
/** The page's own buttons: 16px in, two of 26px on their pill, and 12px of air before the corner. */
const PAGE_BUTTONS_PX = 16 + 64 + 12;
/** The "Live call" badge that leads that pill during a call. */
const LIVE_CALL_PX = 88;
/** The room it takes beyond that to come back, so that a hand holding the list's edge at the limit doesn't flicker it. */
export const CORNER_RETURN_PX = 16;

/** The last window width at which the readouts' suffixes are out of sight (`SegmentDim`'s 900px). */
export const CORNER_SUFFIXES_HIDDEN_MAX_PX = 899;

/** The page column's width from which the full corner stands in it. */
export function fullCornerNeedPx(
  chosen: readonly CornerWidget[],
  { suffixes, liveCall, hasBell = false }: { suffixes: boolean; liveCall: boolean; hasBell?: boolean },
): number {
  const readouts = chosen.filter((widget) => widget.kind === "readout");
  const pill = readouts.reduce((sum, widget) => {
    const room = READOUT_PX[widget.key] ?? OTHER_READOUT_PX;
    return sum + room.figure + (suffixes ? room.suffix : 0);
  }, readouts.length > 0 ? GAP_PX : 0);
  const icons = (chosen.length - readouts.length) * (ROUND_PX + GAP_PX);
  return PAGE_BUTTONS_PX + (liveCall ? LIVE_CALL_PX : 0) + pill + icons + ALWAYS_PX + (hasBell ? ROUND_PX + GAP_PX : 0);
}

/** Follows the page column around `rootRef`; right before the first paint, and in the frame the column changes in. */
export function useCornerFits(rootRef: RefObject<HTMLElement>, needPx: number): boolean {
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const column = rootRef.current?.closest<HTMLElement>("[data-shell-page-column]");
    if (!column) return;
    const measure = () => {
      const width = column.clientWidth;
      // 0 is "not laid out": left as it was.
      if (width <= 0) return;
      const available = width - readSidekickCaptionRightPx(column.ownerDocument);
      setFits((was) => available >= needPx + (was ? 0 : CORNER_RETURN_PX));
    };
    measure();
    // flushSync, or the frame with the column's new width would still have the old corner.
    const observer = new ResizeObserver(() => flushSync(measure));
    observer.observe(column);
    const win = column.ownerDocument.defaultView;
    const onWindowState = () => flushSync(measure);
    win?.addEventListener(SIDEKICK_WINDOW_STATE_EVENT, onWindowState);
    return () => {
      observer.disconnect();
      win?.removeEventListener(SIDEKICK_WINDOW_STATE_EVENT, onWindowState);
    };
  }, [rootRef, needPx]);
  return fits;
}
