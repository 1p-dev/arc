import { useState } from "react";

/**
 * The screen never moves under input (Frank, 21:51). While `hold` is true the
 * value stays what it was when the hold began, so a live update cannot shift,
 * reflow or re-sort anything the person is typing in or about to tap. When the
 * hold ends the latest value applies in the same render, and the rows' own
 * motion carries the change.
 *
 * `pending` says a newer value is waiting, for a line that tells the person.
 */
export function useHeldValue<T>(live: T, hold: boolean): { value: T; pending: boolean } {
  const [shown, setShown] = useState(live);
  // React to the input at render time, not in an effect, so no frame shows the old value after the hold ends.
  if (!hold && shown !== live) setShown(live);
  return hold ? { value: shown, pending: shown !== live } : { value: live, pending: false };
}
