import type { MouseEvent } from "react";

/** A press the browser answers itself, such as Ctrl or Cmd for a new tab: a link's own behaviour, left alone. */
export function opensElsewhere(event: MouseEvent): boolean {
  return event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}
