import { createContext, useContext, useLayoutEffect, type RefObject } from "react";

const RescueContext = createContext<() => void>(() => undefined);

/** The view gives its members the way to keep keyboard focus inside it: `rescue` moves it to the view's own root. */
export const FocusRescueProvider = RescueContext.Provider;

/**
 * Keeps keyboard focus in the view when the element that holds it goes. A member that leaves, or a group that stops
 * being a stack because one of its members did, takes its button from the page while it may have focus, and focus
 * would fall to the page's body, where a keyboard user loses their place (dev-skills/accessibility: move focus
 * before what holds it unmounts or goes inert). In a read-only view the agent causes these while the person is
 * reading, so the view itself, not a neighbour that may be gone too, is where focus goes. Both effects run in the
 * commit, before the browser has moved focus anywhere.
 */
export function useKeepFocus(ref: RefObject<HTMLElement>, leaving: boolean): void {
  const rescue = useContext(RescueContext);
  useLayoutEffect(() => {
    if (leaving && ref.current?.contains(document.activeElement)) rescue();
  }, [leaving, ref, rescue]);
  useLayoutEffect(
    () => () => {
      if (ref.current?.contains(document.activeElement)) rescue();
    },
    [ref, rescue],
  );
}
