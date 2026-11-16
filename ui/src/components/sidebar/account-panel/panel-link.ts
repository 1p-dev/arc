import type { MouseEvent } from "react";

/**
 * A press on one of the panel's links. A plain primary click is picked in the app: the panel closes and the
 * sidebar's own navigation runs (it pins a peeking sidebar first, and closes the phone's drawer after). A click with
 * a modifier, or any other button, is left to the browser (a new tab or window), and the panel stays open.
 */
export function onPanelLinkClick(event: MouseEvent<HTMLAnchorElement>, to: string, pick: (to: string) => void): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  pick(to);
}
