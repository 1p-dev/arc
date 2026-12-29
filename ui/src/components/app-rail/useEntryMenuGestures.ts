import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";

/** As long as the app's other right-click menus take to open under a finger. */
const LONG_PRESS_MS = 700;
/** A finger is never quite still. */
const LONG_PRESS_SLOP_PX = 10;

/**
 * What opens an entry's own menu. A right-click and the keyboard's menu key both arrive as `contextmenu`; a finger's
 * long press is timed here, since not every phone sends one for it.
 */
export function useEntryMenuGestures(onOpenChange?: (open: boolean) => void) {
  const [open, setOpenState] = useState(false);
  const openNow = useRef(false);
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);

  const endPress = useCallback(() => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
  }, []);
  useEffect(() => endPress, [endPress]);

  const setOpen = useCallback(
    (next: boolean) => {
      endPress();
      if (next === openNow.current) return;
      openNow.current = next;
      setOpenState(next);
      onOpenChange?.(next);
    },
    [endPress, onOpenChange],
  );

  const gestures = {
    onContextMenu: (event: MouseEvent) => {
      event.preventDefault();
      setOpen(true);
    },
    onPointerDown: (event: PointerEvent) => {
      endPress();
      if (event.pointerType === "mouse") return;
      press.current = { x: event.clientX, y: event.clientY, timer: setTimeout(() => setOpen(true), LONG_PRESS_MS) };
    },
    onPointerMove: (event: PointerEvent) => {
      const start = press.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > LONG_PRESS_SLOP_PX) endPress();
    },
    onPointerUp: endPress,
    onPointerCancel: endPress,
    // Lifting the finger that opened the menu is a click too, and not a press on the entry.
    onClickCapture: (event: MouseEvent) => {
      if (!openNow.current) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };

  return { open, setOpen, gestures };
}
