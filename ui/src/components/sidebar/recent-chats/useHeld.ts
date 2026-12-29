import { useLayoutEffect, useMemo, useRef } from "react";

/**
 * `live`, and while `holding` what `hold` makes of it and of the value on screen. The pop-up's `useHeldValue` keeps the
 * whole value back; here a part of it goes on updating.
 */
export function useHeld<T>(live: T, holding: boolean, hold: (shown: T, live: T) => T): T {
  const onScreen = useRef(live);
  const holdRef = useRef(hold);
  holdRef.current = hold;
  const value = useMemo(() => (holding ? holdRef.current(onScreen.current, live) : live), [holding, live]);
  useLayoutEffect(() => {
    onScreen.current = value;
  }, [value]);
  return value;
}
