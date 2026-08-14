import { useCallback, useEffect, useMemo, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { isEngramSession } from "@/lib/agent-detail-policy";
import { nextSidebarChatSelection, retainAvailableSidebarChatSelection } from "@/lib/sidebar-chat-selection";
import type { TaggedSessionRow } from "@/monitors/hooks";
import type { SidebarSelectionBusyAction } from "./SidebarChatSelectionControls";

/**
 * The pointer gestures of selection mode: click, shift-range, ctrl-additive,
 * and press-and-drag across rows.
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
}

export function useChatSelectionGestures({
  displayedSessions,
  displayedSessionsByKey,
  activeKeyLookup,
  availableSessionKeys,
  selectedProjectId,
  projectSelectedAgentId,
  unreadOnly,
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
  selectedProjectId: string;
  projectSelectedAgentId: string | null;
  unreadOnly: boolean;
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
  const selectionScopeRef = useRef(
    `${selectedProjectId}:${projectSelectedAgentId ?? "*"}:${unreadOnly}`,
  );

  const clearSelection = useCallback(() => {
    selectionAnchorRef.current = null;
    selectionDragRef.current = null;
    suppressSelectionClickRef.current = null;
    setSelectedKeys(new Set());
    setSelectionMode(false);
    setDraggedChatKeys([]);
    setDeleteSelectionOpen(false);
  }, [setDeleteSelectionOpen, setDraggedChatKeys, setSelectedKeys, setSelectionMode]);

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
    setSelectedKeys((previous) => nextSidebarChatSelection({
      selectedKeys: previous,
      selectionOrder,
      sessionKey,
      anchorKey: selectionAnchorRef.current,
      shiftKey: event.shiftKey,
      additive: event.ctrlKey || event.metaKey,
    }));
    selectionAnchorRef.current = sessionKey;
  }, [selectionBusyAction, selectionOrder, setSelectedKeys]);

  useEffect(() => {
    const endSelectionDrag = () => {
      selectionDragRef.current = null;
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
  }, []);

  useEffect(() => {
    if (!selectionMode) return;
    setSelectedKeys((previous) => retainAvailableSidebarChatSelection({
      selectedKeys: previous,
      availableKeys: availableSessionKeys,
      activeKeys: activeKeyLookup,
    }));
  }, [activeKeyLookup, availableSessionKeys, selectionMode, setSelectedKeys]);

  useEffect(() => {
    const scope = `${selectedProjectId}:${projectSelectedAgentId ?? "*"}:${unreadOnly}`;
    if (scope === selectionScopeRef.current) return;
    selectionScopeRef.current = scope;
    if (selectionMode && selectionBusyAction === null) clearSelection();
  }, [
    clearSelection,
    projectSelectedAgentId,
    selectedProjectId,
    selectionBusyAction,
    selectionMode,
    unreadOnly,
  ]);

  return {
    selectionOrder,
    selectionAnchorRef,
    clearSelection,
    setChatSelected,
    beginSelectionDrag,
    continueSelectionDrag,
    clickSelection,
  };
}
