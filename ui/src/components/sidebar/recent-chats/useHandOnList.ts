import { useEffect, useState, type RefObject } from "react";

/** How long after the pointer has left, or the finger is up, the list may move again: a tap's click comes after the finger. */
export const HAND_OFF_MS = 400;

/**
 * A row's open menu, its dots' or its right-click one, stands beside the row, and a name may be being typed. An open
 * folder has `data-state="open"` too, on an element that is neither a row nor a menu's button.
 */
const STILL_IN_USE = [
  '[aria-haspopup="menu"][aria-expanded="true"]',
  '[data-sidebar-navigation-row][data-state="open"]',
  'input:not([type="search"]):focus',
].join(", ");
/** On a phone "Move to…" opens a sheet over the page once the row's menu has closed. */
const OPEN_SHEET = '[data-vaul-drawer][data-state="open"]';

/**
 * Whether somebody's hand is on the list: a mouse or pen rests on it, a finger is down, or a row is being dragged. A
 * menu or a name being typed keeps it, also when a key opened them. Where the pointer is comes from the events of the
 * whole window, since an element that goes away under it sends no leave of its own.
 */
export function useHandOnList(listRef: RefObject<HTMLElement | null>): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let held = false;
    let resting = false;
    let dragging = false;
    const touched = new Set<EventTarget>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const isOnList = (target: EventTarget | null) => target instanceof Node && listRef.current?.contains(target) === true;
    const isInUse = () => Boolean(listRef.current?.querySelector(STILL_IN_USE) ?? document.querySelector(OPEN_SHEET));

    const hold = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (held) return;
      held = true;
      setOn(true);
    };
    const letGo = () => {
      timer = null;
      if (isInUse()) {
        timer = setTimeout(letGo, HAND_OFF_MS);
        return;
      }
      held = false;
      setOn(false);
    };
    const letGoUnlessHeld = () => {
      if (held && !timer && !resting && !dragging && touched.size === 0) timer = setTimeout(letGo, HAND_OFF_MS);
    };

    const onPointer = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      // None is sent during a drag, so this one says that it is over, also when its row left the page and no dragend came.
      dragging = false;
      resting = isOnList(event.target);
      if (resting) hold();
      else letGoUnlessHeld();
    };
    const onPointerGone = () => {
      resting = false;
      letGoUnlessHeld();
    };
    // The browser cancels the pointer as a drag starts, and says that it has left the page.
    const onDragStart = (event: DragEvent) => {
      if (!isOnList(event.target)) return;
      dragging = true;
      hold();
    };
    const onDragDone = () => {
      dragging = false;
      letGoUnlessHeld();
    };

    // Touch events, not pointer events: those end as soon as the finger scrolls. They go to the element the finger came
    // down on, even when that is no longer in the page, so the lift is heard there.
    const forget = (target: EventTarget) => {
      touched.delete(target);
      target.removeEventListener("touchend", onLift);
      target.removeEventListener("touchcancel", onLift);
    };
    /** Drops the touches whose end was never heard. */
    const forgetAllBut = (touches: TouchList) => {
      const down = new Set([...touches].map((touch) => touch.target));
      [...touched].filter((target) => !down.has(target)).forEach(forget);
    };
    const onLift = (event: Event) => {
      forgetAllBut((event as TouchEvent).touches);
      letGoUnlessHeld();
    };
    const onTouchStart = (event: TouchEvent) => {
      forgetAllBut(event.touches);
      if (event.target && isOnList(event.target)) {
        hold();
        touched.add(event.target);
        event.target.addEventListener("touchend", onLift);
        event.target.addEventListener("touchcancel", onLift);
      }
      letGoUnlessHeld();
    };

    // A key may be opening a row's menu, which then keeps the hold.
    const onKey = (event: KeyboardEvent) => {
      if (!isOnList(event.target)) return;
      hold();
      letGoUnlessHeld();
    };
    // A tab left by a key sends nothing for the mouse that rested on it.
    const onHidden = () => {
      if (document.visibilityState !== "hidden") return;
      resting = false;
      dragging = false;
      [...touched].forEach(forget);
      letGoUnlessHeld();
    };

    const page = document.documentElement;
    const heard = { capture: true, passive: true };
    window.addEventListener("pointermove", onPointer, heard);
    window.addEventListener("pointerover", onPointer, heard);
    page.addEventListener("pointerleave", onPointerGone);
    window.addEventListener("dragstart", onDragStart, heard);
    window.addEventListener("dragend", onDragDone, heard);
    window.addEventListener("drop", onDragDone, heard);
    window.addEventListener("touchstart", onTouchStart, heard);
    window.addEventListener("keydown", onKey, heard);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      if (timer) clearTimeout(timer);
      [...touched].forEach(forget);
      window.removeEventListener("pointermove", onPointer, heard);
      window.removeEventListener("pointerover", onPointer, heard);
      page.removeEventListener("pointerleave", onPointerGone);
      window.removeEventListener("dragstart", onDragStart, heard);
      window.removeEventListener("dragend", onDragDone, heard);
      window.removeEventListener("drop", onDragDone, heard);
      window.removeEventListener("touchstart", onTouchStart, heard);
      window.removeEventListener("keydown", onKey, heard);
      document.removeEventListener("visibilitychange", onHidden);
    };
  }, [listRef]);
  return on;
}
