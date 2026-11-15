import { BOTTOM_BAR_ROW_PX } from "./BottomBar";

/**
 * The page's edges inside the phone's frame, as PhoneFrame publishes them on <html> for what floats over the page
 * from outside the frame (the assistant's phone panel, the toasts): `--phone-frame-head` and `--phone-frame-foot`.
 */

/** From the screen's top to the page's top: the clock's room and the rows above the page. */
export function phoneFrameHead(headRowsPx: number): string {
  return `calc(var(--safe-top) + ${headRowsPx}px)`;
}

/** From the screen's foot to the page's foot: the bar's row, the home indicator's room alone, or nothing. */
export function phoneFrameFoot({ barOpen, keyboardOpen }: { barOpen: boolean; keyboardOpen: boolean }): string {
  if (keyboardOpen) return "0px";
  return barOpen ? `calc(${BOTTOM_BAR_ROW_PX}px + var(--safe-bottom))` : "var(--safe-bottom)";
}
