import { useEffect } from "react";

let wasKey = false;
const onKey = () => { wasKey = true; };
const onPointer = () => { wasKey = false; };

/** Whether the person last used a key, and not the mouse or a finger. Known while something calls `useWatchLastInput`. */
export const lastInputWasKey = () => wasKey;

/**
 * `:focus-visible` can't say how something was opened: once Escape has given the focus back to an entry, it still matches
 * on a press with the mouse.
 */
export function useWatchLastInput(): void {
  useEffect(() => {
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("pointermove", onPointer, { capture: true, passive: true });
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("pointermove", onPointer, true);
    };
  }, []);
}
