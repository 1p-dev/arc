import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Calls `onPressOutside` when a press lands outside every element in `inside`
 * while `active`: something that opens in place, with no Radix layer of its
 * own, closes on an outside press the way a popover does.
 *
 * A mouse or pen press counts on pointerdown, in the capture phase, so a
 * handler that stops the event further down cannot keep it open. A touch
 * counts on the click that follows it, as Radix's DismissableLayer waits, so a
 * finger that starts a scroll elsewhere leaves it open; any later press drops
 * that wait.
 */
export function usePressOutside(
  active: boolean,
  inside: ReadonlyArray<RefObject<Element | null>>,
  onPressOutside: () => void,
): void {
  const latest = useRef({ inside, onPressOutside });
  useLayoutEffect(() => {
    latest.current = { inside, onPressOutside };
  });

  useEffect(() => {
    if (!active) return;
    const dismiss = () => latest.current.onPressOutside();
    const dropPendingTouch = () => document.removeEventListener("click", dismiss);
    const onPointerDown = (event: PointerEvent) => {
      dropPendingTouch();
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (latest.current.inside.some((ref) => ref.current?.contains(target))) return;
      if (event.pointerType === "touch") document.addEventListener("click", dismiss, { once: true });
      else dismiss();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      dropPendingTouch();
    };
  }, [active]);
}
