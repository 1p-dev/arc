/**
 * Something in the thread being pressed must not move away from under the finger or the pointer. While a finger or a
 * mouse button is down in the thread, or the pointer rests on something that can be pressed there, the follow waits
 * (Thread.tsx); `onRelease` runs when it may go on.
 */

const PRESSABLE = 'button, a[href], input, select, textarea, summary, [role="button"]';

export type PointerHold = {
  readonly held: boolean;
  dispose(): void;
};

export function createPointerHold(content: HTMLElement, onRelease: () => void): PointerHold {
  let down = false;
  /** What the mouse was last moved onto. A row that slides under a parked mouse does not count, or it would stop the
   *  chat wherever the mouse was left; nor does a finger, which rests on nothing once it has lifted. */
  let restsOn: Element | null = null;
  let at = { x: NaN, y: NaN };
  let wasHeld = false;

  // Read when asked: a button that has gone, or slid out from under the mouse, holds nothing.
  const held = () => down || restsOn?.matches(":hover") === true;
  const check = () => {
    const now = held();
    if (wasHeld && !now) onRelease();
    wasHeld = now;
  };
  const onDown = (event: PointerEvent) => {
    // Another mouse button opens a menu or scrolls, and its release may never reach the page.
    if (event.pointerType === "mouse" && event.button !== 0) return;
    down = true;
    wasHeld = true;
  };
  const onUp = () => {
    if (!down) return;
    down = false;
    check();
  };
  const onMove = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    // Released where the page could not see it (a system menu, another window).
    if (event.buttons === 0) down = false;
    if (event.clientX !== at.x || event.clientY !== at.y) {
      at = { x: event.clientX, y: event.clientY };
      restsOn = event.target instanceof Element ? event.target.closest(PRESSABLE) : null;
    }
    check();
  };
  const onLeave = () => {
    restsOn = null;
    check();
  };

  content.addEventListener("pointerdown", onDown);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onUp);
  content.addEventListener("pointermove", onMove, { passive: true });
  content.addEventListener("pointerleave", onLeave);
  return {
    get held() {
      const now = held();
      wasHeld = now;
      return now;
    },
    dispose() {
      content.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      content.removeEventListener("pointermove", onMove);
      content.removeEventListener("pointerleave", onLeave);
    },
  };
}
