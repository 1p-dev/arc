import { useRef, type PointerEvent, type MouseEvent } from "react";

/** Controls inside the effort area that keep their own click (the Fast switch, a link). The bar's own stops are not
 *  here: a click on a stop moves to the nearest stop, which is itself. */
const OWN_ACTION = "a, input, label, [role=switch], button:not([role=radio])";

/**
 * Click and drag anywhere in the effort area to move the bar to the nearest stop (operator, 2026-11-14: "clicking
 * anywhere in the line should move it to the nearest position"). "Nearest" is measured along the track's horizontal
 * axis only, so a click above or below the thin track counts as the same distance along it. The track is the
 * area's `[role=radiogroup]`, whose stops sit at even steps across its width.
 *
 * A press starts a drag; moving while pressed follows the pointer, a drag that moved swallows the click that follows
 * it, and a plain click or tap moves once. The keyboard stays with the stops (EffortBar's arrow keys).
 */
export function useNearestStop(levels: string[], onPick: (level: string) => void, enabled: boolean) {
  const rootRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ startX: number; moved: boolean; last: string | null } | null>(null);
  const swallowClick = useRef(false);

  const nearest = (clientX: number): number | null => {
    const track = rootRef.current?.querySelector<HTMLElement>("[role=radiogroup]");
    if (!track || levels.length === 0) return null;
    const box = track.getBoundingClientRect();
    if (box.width <= 0) return null;
    const ratio = Math.min(1, Math.max(0, (clientX - box.left) / box.width));
    return Math.round(ratio * (levels.length - 1));
  };
  const pick = (index: number) => {
    onPick(levels[index]);
    // The keyboard carries on from the stop just chosen.
    rootRef.current?.querySelectorAll<HTMLElement>("[role=radio]")[index]?.focus({ preventScroll: true });
  };
  const ownAction = (target: EventTarget | null) => target instanceof Element && target.closest(OWN_ACTION) !== null;

  return {
    ref: rootRef,
    handlers: enabled
      ? {
          onClick(e: MouseEvent<HTMLDivElement>) {
            if (swallowClick.current) return;
            if (ownAction(e.target)) return;
            const index = nearest(e.clientX);
            if (index !== null) pick(index);
          },
          onPointerDown(e: PointerEvent<HTMLDivElement>) {
            if (e.button !== 0 || ownAction(e.target)) return;
            drag.current = { startX: e.clientX, moved: false, last: null };
            e.currentTarget.setPointerCapture?.(e.pointerId);
          },
          onPointerMove(e: PointerEvent<HTMLDivElement>) {
            const d = drag.current;
            if (!d) return;
            if (!d.moved && Math.abs(e.clientX - d.startX) < 4) return;
            d.moved = true;
            const index = nearest(e.clientX);
            if (index !== null && levels[index] !== d.last) {
              d.last = levels[index];
              pick(index);
            }
          },
          onPointerUp(e: PointerEvent<HTMLDivElement>) {
            const d = drag.current;
            drag.current = null;
            e.currentTarget.releasePointerCapture?.(e.pointerId);
            if (d?.moved) {
              swallowClick.current = true;
              setTimeout(() => {
                swallowClick.current = false;
              }, 0);
            }
          },
          onPointerCancel() {
            drag.current = null;
          },
        }
      : {},
  };
}
