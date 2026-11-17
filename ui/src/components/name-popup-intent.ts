import type { FocusEvent } from "react";

/**
 * How long the pointer rests on a member or a node before its name popup opens. The agent strip over the composer,
 * whose pattern this is, waits 300ms.
 */
export const NAME_POPUP_DELAY_MS = 200;

/**
 * Radix opens a popup on focus as well as on hover. Focus put back after a press (a sheet's Cancel) is not the
 * keyboard reaching the tile, and a popup then would open just after a click: only focus the browser shows as the
 * keyboard's opens one.
 */
export function keyboardFocusOnly(event: FocusEvent<HTMLElement>): void {
  let keyboard = true;
  try {
    keyboard = event.currentTarget.matches(":focus-visible");
  } catch {
    // An engine without the selector: open, as Radix would.
  }
  if (!keyboard) event.preventDefault();
}
