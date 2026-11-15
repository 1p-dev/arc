import { useLayoutEffect, type CSSProperties, type ReactNode } from "react";
import { BOTTOM_BAR_ROW_PX } from "./BottomBar";
import { phoneFrameFoot, phoneFrameHead } from "./frame-edges";
import "./phone-shell.css";

export interface PhoneFrameProps {
  /** The top row (TopRow), or null where it steps aside: Admin, offline reading, the chat's Preview. */
  topRow: ReactNode | null;
  /** A row of its own under the top row's place: the assistant's strip where there is no top row (Admin). */
  subRow?: ReactNode | null;
  /** How tall the rows above the page are together (the top row and the sub-row), for what floats over the page. */
  headRowsPx: number;
  /** Above everything in the frame but the clock's room: the safe-mode warning. */
  banner?: ReactNode;
  /** Laid out against the box of the top row and the page: the Menu's swipe edge, and the Menu it opens. */
  edge?: ReactNode;
  /** The bottom bar (BottomBar), or null where there is none (offline reading). */
  bar: ReactNode | null;
  /** Whether the bar's row is open; closed it keeps the home indicator's room alone. */
  barOpen: boolean;
  /** The keyboard's one signal: a text field has focus on the phone. */
  keyboardOpen: boolean;
  /** The page: the /search scope strip, then <main>. */
  children: ReactNode;
}

/**
 * The phone's frame (private-repo/1p/plans/mobile-shell/, section 03): one box the size of the visible screen,
 * with the clock's room, the top row, the page and the bottom bar as its rows (phone-shell.css). The bar and the top
 * row are laid out in it, never fixed over the page, so the page is whatever is left between them and needs no
 * padding or arithmetic for either, and the bar ends where the frame ends. The frame clips and never scrolls; each
 * page scrolls inside itself.
 *
 * Two things outside it float over the page and need the page's edges, the assistant's phone panel and the toasts;
 * the frame publishes them on <html> while it is up: `--phone-frame-head`, from the screen's top to the page's top,
 * and `--phone-frame-foot`, from the screen's foot to the page's foot. It also marks <html> with `data-phone-shell`,
 * which hands the phone's room to the frame (phone-shell.css).
 */
export function PhoneFrame({
  topRow,
  subRow = null,
  headRowsPx,
  banner = null,
  edge = null,
  bar,
  barOpen,
  keyboardOpen,
  children,
}: PhoneFrameProps) {
  usePhoneFrameEdges({ headRowsPx, barOpen, keyboardOpen });

  return (
    <div
      data-phone-frame
      data-keyboard={keyboardOpen ? "open" : undefined}
      // The page's wash runs from the screen's top, behind the clock and the top row, which is no bar.
      className={`phone-frame${topRow ? " page-backdrop" : ""}`}
      style={{ "--phone-bar-row": `${BOTTOM_BAR_ROW_PX}px` } as CSSProperties}
    >
      <div aria-hidden="true" data-phone-top-strip className="phone-frame__strip" />
      {banner}
      {/* data-shell-page-column: the corner writes --shell-corner-w here, as it does on the desktop's column. */}
      <div data-shell-page-column className="phone-frame__column">
        {topRow}
        {subRow}
        <div data-phone-page className="phone-frame__page">
          {children}
        </div>
        {edge}
      </div>
      <div data-phone-bar-row data-collapsed={barOpen ? undefined : ""} className="phone-frame__bar">
        {bar}
      </div>
    </div>
  );
}

/**
 * Publishes the page's edges on <html> for what floats over the page from outside the frame, and marks <html> while
 * the frame is up. Before the first paint, so nothing is drawn against the edges a frame earlier.
 */
function usePhoneFrameEdges({ headRowsPx, barOpen, keyboardOpen }: { headRowsPx: number; barOpen: boolean; keyboardOpen: boolean }) {
  useLayoutEffect(() => {
    const html = document.documentElement;
    html.setAttribute("data-phone-shell", "");
    return () => {
      html.removeAttribute("data-phone-shell");
      html.style.removeProperty("--phone-frame-head");
      html.style.removeProperty("--phone-frame-foot");
    };
  }, []);

  useLayoutEffect(() => {
    const html = document.documentElement;
    html.style.setProperty("--phone-frame-head", phoneFrameHead(headRowsPx));
    html.style.setProperty("--phone-frame-foot", phoneFrameFoot({ barOpen, keyboardOpen }));
  }, [headRowsPx, barOpen, keyboardOpen]);
}
