/**
 * One tab stop per group with roving focus, as the demo's `useRovingGroup`:
 * Tab lands on the selected item (or the first), arrow keys move, Home and End
 * jump, Enter or Space picks, and a locked group leaves the tab order
 * (dev-skills/accessibility, "Groups of selectable items").
 *
 * A group of native buttons passes `nativeActivation`: the browser already
 * turns Enter and Space into a click, and a second handler would run the pick
 * twice.
 */
import { useCallback, useRef, useState, type KeyboardEvent } from "react";

export interface RovingBinding {
  tabIndex: number;
  ref: (el: HTMLElement | null) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onFocus: () => void;
}

export interface RovingOptions {
  /** The items are native buttons: leave Enter and Space to the browser. */
  nativeActivation?: boolean;
}

export function useRovingGroup(
  ids: readonly string[],
  selected: string | null | undefined,
  locked: boolean,
  onPick: (id: string) => void,
  options: RovingOptions = {},
): (id: string) => RovingBinding {
  const [focusId, setFocusId] = useState<string | null>(null);
  const refs = useRef<Record<string, HTMLElement | null>>({});
  const current =
    (focusId && ids.includes(focusId) ? focusId : null) ?? (selected && ids.includes(selected) ? selected : null) ?? ids[0];
  const nativeActivation = options.nativeActivation === true;

  const onKeyDown = useCallback(
    (id: string) => (event: KeyboardEvent<HTMLElement>) => {
      if (locked) return;
      const index = ids.indexOf(id);
      let next: string | undefined;
      switch (event.key) {
        case "ArrowRight":
        case "ArrowDown":
          next = ids[(index + 1) % ids.length];
          break;
        case "ArrowLeft":
        case "ArrowUp":
          next = ids[(index - 1 + ids.length) % ids.length];
          break;
        case "Home":
          next = ids[0];
          break;
        case "End":
          next = ids[ids.length - 1];
          break;
        case "Enter":
        case " ":
          if (nativeActivation) return;
          event.preventDefault();
          onPick(id);
          return;
        default:
          return;
      }
      if (next !== undefined) {
        event.preventDefault();
        setFocusId(next);
        refs.current[next]?.focus();
      }
    },
    [ids, locked, nativeActivation, onPick],
  );

  return useCallback(
    (id: string): RovingBinding => ({
      tabIndex: locked ? -1 : id === current ? 0 : -1,
      ref: (el) => {
        refs.current[id] = el;
      },
      onKeyDown: onKeyDown(id),
      onFocus: () => setFocusId(id),
    }),
    [current, locked, onKeyDown],
  );
}
