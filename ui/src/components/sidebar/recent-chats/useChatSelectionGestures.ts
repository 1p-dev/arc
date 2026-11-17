import { useCallback, useEffect, useMemo, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { isEngramSession } from "@/lib/agent-detail-policy";
import { nextSidebarChatSelection, retainAvailableSidebarChatSelection, sidebarChatRange } from "@/lib/sidebar-chat-selection";
import type { TaggedSessionRow } from "@/monitors/hooks";
import type { SidebarSelectionBusyAction } from "./SidebarChatSelectionControls";

/**
 * The pointer gestures of selection mode: click and ctrl-click (toggle one row),
 * shift-click (add the range from the anchor, keeping what is chosen), and
 * press-and-drag across rows; and the three ways into it (private-repo/1p/plans/ui-shell/
 * B40), now that the row's leading glyph that used to start it is gone: Select
 * in the row's menu (session-rows), Ctrl or Cmd click on a row
 * (`startsSelectionByClick`), and a long press on touch (`beginSelectionLongPress`).
 *
 * The selection STATE stays in the list component, because `useActiveSessionKeys`
 * needs `selectionMode` long before the derived rows these gestures read exist.
 * This hook owns the behaviour, not the flags.
 *
 * Two rows can never be selected: an Engram session, and the chat currently
 * open. Both checks live in `setChatSelected` and in `selectionOrder`, so a
 * shift-range that spans them skips them rather than silently including them.
 */
export interface ChatSelectionGestures {
  /** Selectable keys in display order -- the axis a shift-range walks. */
  selectionOrder: string[];
  /** Last row the operator touched; the fixed end of a shift-range. */
  selectionAnchorRef: React.MutableRefObject<string | null>;
  clearSelection: () => void;
  setChatSelected: (sessionKey: string, selected: boolean) => void;
  beginSelectionDrag: (event: ReactPointerEvent<HTMLElement>, sessionKey: string, selected: boolean) => void;
  continueSelectionDrag: (event: ReactPointerEvent<HTMLElement>, sessionKey: string) => void;
  clickSelection: (event: ReactMouseEvent<HTMLElement>, sessionKey: string) => void;
  /** A touch press on a row outside selection mode: held for
   *  SELECTION_LONG_PRESS_MS without moving, it calls `onLongPress`. */
  beginSelectionLongPress: (event: ReactPointerEvent<HTMLElement>, sessionKey: string, onLongPress: () => void) => void;
  /** The press moved: past a few pixels it is a scroll, not a long press. */
  moveSelectionLongPress: (event: ReactPointerEvent<HTMLElement>) => void;
  /** The contextmenu a touch long press raises (Android sends one) belongs to
   *  the press: it starts selection instead of opening the row's menu. True
   *  when the press took the event, which is then default-prevented. */
  takeLongPressContextMenu: (event: ReactMouseEvent<HTMLElement>, sessionKey: string) => boolean;
  /** The click that ends a long press must not toggle the row it just
   *  selected. True (once) for that click. */
  takeLongPressClick: (sessionKey: string) => boolean;
}

/** How long a touch rests on a row before selection mode starts (B40). */
export const SELECTION_LONG_PRESS_MS = 500;
/** A press that travels further than this is a scroll, not a long press. */
const LONG_PRESS_SLOP_PX = 10;

/**
 * Ctrl or Cmd with a plain left click: outside selection mode it starts
 * selection with that row (B40), as in a file manager; inside it the same keys
 * add to the selection (`clickSelection`).
 */
export function startsSelectionByClick(event: { button: number; ctrlKey: boolean; metaKey: boolean }): boolean {
  return event.button === 0 && (event.ctrlKey || event.metaKey);
}

export function useChatSelectionGestures({
  displayedSessions,
  displayedSessionsByKey,
  activeKeyLookup,
  availableSessionKeys,
  scopeIdentity,
  selectionMode,
  selectionBusyAction,
  setSelectedKeys,
  setSelectionMode,
  setDraggedChatKeys,
  setDeleteSelectionOpen,
}: {
  displayedSessions: TaggedSessionRow[];
  displayedSessionsByKey: Map<string, TaggedSessionRow>;
  /** Lower-cased keys of chats open right now. */
  activeKeyLookup: Set<string>;
  availableSessionKeys: Set<string>;
  scopeIdentity: string;
  selectionMode: boolean;
  selectionBusyAction: SidebarSelectionBusyAction;
  setSelectedKeys: (update: Set<string> | ((previous: Set<string>) => Set<string>)) => void;
  setSelectionMode: (on: boolean) => void;
  setDraggedChatKeys: (keys: string[]) => void;
  setDeleteSelectionOpen: (open: boolean) => void;
}): ChatSelectionGestures {
  const selectionOrder = useMemo(
    () => displayedSessions
      .filter((session) => (
        !isEngramSession(session.key, session.agentId)
        && !activeKeyLookup.has(session.key.toLowerCase())
      ))
      .map((session) => session.key),
    [activeKeyLookup, displayedSessions],
  );
  const selectionAnchorRef = useRef<string | null>(null);
  const selectionDragRef = useRef<{ selecting: boolean } | null>(null);
  const suppressSelectionClickRef = useRef<string | null>(null);
  const selectionScopeRef = useRef(scopeIdentity);

  const clearSelection = useCallback(() => {
    selectionAnchorRef.current = null;
    selectionDragRef.current = null;
    suppressSelectionClickRef.current = null;
    setSelectedKeys(new Set());
    setSelectionMode(false);
    setDraggedChatKeys([]);
    setDeleteSelectionOpen(false);
  }, [setDeleteSelectionOpen, setDraggedChatKeys, setSelectedKeys, setSelectionMode]);
  // A scope change drops a selection that no longer applies -- but not while a
  // bulk action is mid-flight. `clearSelection` closes the delete dialog, which
  // is where the progress and the Cancel control live, so clearing under a
  // running hide/move/delete strands the operator with no way to stop work that
  // keeps going. The busy action owns the selection until it finishes.
  if (selectionScopeRef.current !== scopeIdentity) {
    selectionScopeRef.current = scopeIdentity;
    if (selectionBusyAction === null) clearSelection();
  }

  const setChatSelected = useCallback((sessionKey: string, selected: boolean) => {
    const session = displayedSessionsByKey.get(sessionKey);
    if (
      !session
      || isEngramSession(session.key, session.agentId)
      || activeKeyLookup.has(sessionKey.toLowerCase())
    ) {
      return;
    }
    setSelectedKeys((previous) => {
      if (previous.has(sessionKey) === selected) return previous;
      const next = new Set(previous);
      if (selected) next.add(sessionKey);
      else next.delete(sessionKey);
      return next;
    });
  }, [activeKeyLookup, displayedSessionsByKey, setSelectedKeys]);

  const beginSelectionDrag = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    sessionKey: string,
    selected: boolean,
  ) => {
    if (
      event.pointerType === "touch"
      || event.button > 0
      || selected
      || event.shiftKey
      || event.ctrlKey
      || event.metaKey
      || selectionBusyAction !== null
    ) {
      return;
    }
    event.preventDefault();
    const selecting = !selected;
    selectionDragRef.current = { selecting };
    suppressSelectionClickRef.current = sessionKey;
    selectionAnchorRef.current = sessionKey;
    setChatSelected(sessionKey, selecting);
  }, [selectionBusyAction, setChatSelected]);

  const continueSelectionDrag = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    sessionKey: string,
  ) => {
    const drag = selectionDragRef.current;
    if (
      !drag
      || event.pointerType === "touch"
      || ((event.buttons || 1) & 1) === 0
      || selectionBusyAction !== null
    ) {
      return;
    }
    event.preventDefault();
    suppressSelectionClickRef.current = sessionKey;
    setChatSelected(sessionKey, drag.selecting);
  }, [selectionBusyAction, setChatSelected]);

  const clickSelection = useCallback((
    event: ReactMouseEvent<HTMLElement>,
    sessionKey: string,
  ) => {
    if (selectionBusyAction !== null) return;
    if (suppressSelectionClickRef.current === sessionKey) {
      suppressSelectionClickRef.current = null;
      return;
    }
    const anchorKey = selectionAnchorRef.current;
    setSelectedKeys((previous) => nextSidebarChatSelection({
      selectedKeys: previous,
      selectionOrder,
      sessionKey,
      anchorKey,
      shiftKey: event.shiftKey,
    }));
    // A shift-range adds to the selection and leaves the anchor where it was, so
    // the next Shift-click adjusts that range; every other click moves it.
    if (!(event.shiftKey && sidebarChatRange(selectionOrder, anchorKey, sessionKey))) {
      selectionAnchorRef.current = sessionKey;
    }
  }, [selectionBusyAction, selectionOrder, setSelectedKeys]);

  // The long press (B40). Radix's context-menu trigger starts its own 700 ms
  // press from the same pointerdown; the row's handler runs first and
  // default-prevents the event, which tells Radix to stand down
  // (composeEventHandlers), so one press does one thing: it selects.
  const longPressRef = useRef<{ key: string; x: number; y: number; timer: number; fire: () => void } | null>(null);
  const longPressFiredKeyRef = useRef<string | null>(null);
  const cancelSelectionLongPress = useCallback(() => {
    const press = longPressRef.current;
    if (press) window.clearTimeout(press.timer);
    longPressRef.current = null;
  }, []);

  const beginSelectionLongPress = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    sessionKey: string,
    onLongPress: () => void,
  ) => {
    // Every new press clears the last one's mark, in or out of selection mode.
    longPressFiredKeyRef.current = null;
    cancelSelectionLongPress();
    if (event.pointerType !== "touch" || selectionMode || selectionBusyAction !== null) return;
    event.preventDefault();
    const fire = () => {
      longPressRef.current = null;
      longPressFiredKeyRef.current = sessionKey;
      onLongPress();
    };
    longPressRef.current = {
      key: sessionKey,
      x: event.clientX,
      y: event.clientY,
      timer: window.setTimeout(fire, SELECTION_LONG_PRESS_MS),
      fire,
    };
  }, [cancelSelectionLongPress, selectionBusyAction, selectionMode]);

  const moveSelectionLongPress = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const press = longPressRef.current;
    if (!press) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > LONG_PRESS_SLOP_PX) {
      cancelSelectionLongPress();
    }
  }, [cancelSelectionLongPress]);

  const takeLongPressContextMenu = useCallback((
    event: ReactMouseEvent<HTMLElement>,
    sessionKey: string,
  ) => {
    const press = longPressRef.current;
    if (press && press.key === sessionKey) {
      window.clearTimeout(press.timer);
      press.fire();
    } else if (longPressFiredKeyRef.current !== sessionKey) {
      return false;
    }
    event.preventDefault();
    return true;
  }, []);

  const takeLongPressClick = useCallback((sessionKey: string) => {
    if (longPressFiredKeyRef.current !== sessionKey) return false;
    longPressFiredKeyRef.current = null;
    return true;
  }, []);

  useEffect(() => cancelSelectionLongPress, [cancelSelectionLongPress]);

  useEffect(() => {
    const endSelectionDrag = () => {
      selectionDragRef.current = null;
      // A lifted or cancelled press (a tap, or the browser taking over to
      // scroll) is not a long press.
      cancelSelectionLongPress();
      window.setTimeout(() => {
        suppressSelectionClickRef.current = null;
      }, 0);
    };
    window.addEventListener("pointerup", endSelectionDrag);
    window.addEventListener("pointercancel", endSelectionDrag);
    window.addEventListener("blur", endSelectionDrag);
    return () => {
      window.removeEventListener("pointerup", endSelectionDrag);
      window.removeEventListener("pointercancel", endSelectionDrag);
      window.removeEventListener("blur", endSelectionDrag);
    };
  }, [cancelSelectionLongPress]);

  useEffect(() => {
    if (!selectionMode) return;
    setSelectedKeys((previous) => retainAvailableSidebarChatSelection({
      selectedKeys: previous,
      availableKeys: availableSessionKeys,
      activeKeys: activeKeyLookup,
    }));
  }, [activeKeyLookup, availableSessionKeys, selectionMode, setSelectedKeys]);

  return {
    selectionOrder,
    selectionAnchorRef,
    clearSelection,
    setChatSelected,
    beginSelectionDrag,
    continueSelectionDrag,
    clickSelection,
    beginSelectionLongPress,
    moveSelectionLongPress,
    takeLongPressContextMenu,
    takeLongPressClick,
  };
}
