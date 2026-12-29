import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { PEEK_CLOSE_MS, PEEK_OPEN_MS } from "@/hooks/useSidebarPeek";
import { opensElsewhere } from "./plain-press";

/** A menu the pointer opened by resting takes no focus, and closes when the pointer leaves. One that was asked for stays. */
type OpenedBy = "rest" | "press" | "key";

export interface RailMenuOptions {
  /** Whether the entry has a page of its own, which a press then opens. */
  hasPage: boolean;
  onPress: () => void;
}

/**
 * When an entry's small menu of pages opens and closes.
 *
 * - A mouse: resting on the entry opens it, and leaving both closes it. A press opens the entry's page; an entry with
 *   no page of its own opens the menu on a press too.
 * - A finger, which cannot rest: a press opens the menu, whose first row is the page.
 * - The keyboard: Enter opens the page, the down arrow and Space the menu. With no page, all three open the menu.
 */
export function useRailMenu({ hasPage, onPress }: RailMenuOptions) {
  const [open, setOpen] = useState(false);
  const openedBy = useRef<OpenedBy>("key");
  const byFinger = useRef(false);
  /** While the entry's own menu is open, this one stays shut. */
  const givenWay = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => clearTimer, [clearTimer]);

  const close = useCallback(() => {
    clearTimer();
    setOpen(false);
  }, [clearTimer]);

  /** For the entry's own menu to say when it opens and closes: the two never stand open together. */
  const giveWay = useCallback(
    (toOwnMenu: boolean) => {
      givenWay.current = toOwnMenu;
      if (toOwnMenu) close();
    },
    [close],
  );

  const onPointerEnter = (event: PointerEvent) => {
    if (event.pointerType === "touch" || givenWay.current) return;
    clearTimer();
    if (open) return;
    timer.current = setTimeout(() => {
      openedBy.current = "rest";
      setOpen(true);
    }, PEEK_OPEN_MS);
  };

  const onPointerLeave = (event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    clearTimer();
    if (open && openedBy.current === "rest") timer.current = setTimeout(() => setOpen(false), PEEK_CLOSE_MS);
  };

  const onPointerDown = (event: PointerEvent) => {
    byFinger.current = event.pointerType === "touch";
    clearTimer();
  };

  const onClick = (event: MouseEvent) => {
    clearTimer();
    const finger = byFinger.current;
    byFinger.current = false;
    if (opensElsewhere(event)) return;
    event.preventDefault();
    if (hasPage && !finger) {
      setOpen(false);
      onPress();
      return;
    }
    // Resting had opened it already: the press keeps it, where closing it would undo what the press asks for.
    const keep = open && openedBy.current === "rest";
    openedBy.current = "press";
    setOpen(keep || !open);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (event.key !== "Enter" && event.key !== " " && event.key !== "ArrowDown") return;
    // Taken here, so that no click follows from the key.
    event.preventDefault();
    clearTimer();
    openedBy.current = "key";
    const toPage = hasPage && event.key === "Enter";
    setOpen(!toPage);
    if (toPage) onPress();
  };

  /** Whether the menu may take focus and give it back: a pointer that only rested
   *  never pulls the caret out of a field, and the entry's own menu keeps the focus it has just taken. */
  const movesFocus = () => openedBy.current !== "rest" && !givenWay.current;

  return {
    open,
    setOpen,
    close,
    giveWay,
    movesFocus,
    triggerProps: { onPointerEnter, onPointerLeave, onPointerDown, onClick, onKeyDown },
    contentProps: { onPointerEnter: clearTimer, onPointerLeave },
  };
}
