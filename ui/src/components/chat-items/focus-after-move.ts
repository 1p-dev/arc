import { useEffect, useRef, type RefObject } from "react";

/**
 * Keyboard focus after an item has moved. The menu that moved it goes with the item's old place, and focus would fall to
 * the page. It goes to the item's new control in the transcript instead: the line's button, or the icon of an item that
 * came back. Only when focus was lost: someone who has gone on typing keeps their place.
 */
const WAIT_MS = 3000;

let expected: { key: string; until: number } | null = null;

export function expectFocusAfterMove(key: string): void {
  expected = { key, until: Date.now() + WAIT_MS };
}

export function forgetFocusAfterMove(): void {
  expected = null;
}

/** On the item's control in the transcript: takes the focus a move of this item left behind. */
export function useFocusAfterMove(key: string): RefObject<HTMLButtonElement> {
  const control = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (expected?.key !== key || Date.now() > expected.until) return;
    // A frame later, once the menu that closed has let go of the focus.
    const frame = requestAnimationFrame(() => {
      forgetFocusAfterMove();
      const active = document.activeElement;
      if (active && active !== document.body) return;
      control.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [key]);
  return control;
}
