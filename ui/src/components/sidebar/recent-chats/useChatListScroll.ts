import { useLayoutEffect, useMemo, useRef, type RefObject } from "react";

/** How long after a chat change the list's scroll stays where it was. */
export const SCROLL_LOCK_MS = 800;

export interface ChatListScrollController {
  /** Scroll the list back to 0 for an explicit filter or agent change, breaking any chat-change lock. */
  resetToTop: () => void;
  /** Capture the list's scroll position right before the agent picker opens and clamps the scroller. */
  beforeOpenAgentPicker: () => void;
  /** Keep the controller aligned with chat search opening or clearing, breaking any chat-change lock. */
  onSearchOpenChange: (open: boolean) => void;
  /** Track the user's scroll position on the list scroller. */
  onScroll: (scrollTop: number) => void;
  /** Record a programmatic scroll applied to the list (open-row reveal or search restore). */
  noteScroll: (scrollTop: number) => void;
}

/**
 * Keeps the chat list's scroll position predictable now that the search box and filters stay in view:
 * - An explicit filter or agent change resets to 0 (`resetToTop`).
 * - Opening the agent picker shows it from 0 and dismissing it without choosing puts the list back where it was.
 * - Opening a chat locks the list's scroll for `SCROLL_LOCK_MS` so scope/stand-in/helper commits cannot move it,
 *   while a filter change, agent picker or search immediately breaks that lock so it never pulls the list back.
 */
export function useChatListScroll({
  scrollRef,
  activeKey,
  pickingAgent,
  searchOpen,
  lockMs = SCROLL_LOCK_MS,
  getTopTarget,
}: {
  scrollRef: RefObject<HTMLElement | null>;
  activeKey: string | undefined;
  pickingAgent: boolean;
  searchOpen?: boolean;
  lockMs?: number;
  /** Scroll top to land on when resetting the list (defaults to 0; Compact Sidebar keeps a pinned search header in place). */
  getTopTarget?: () => number;
}): ChatListScrollController {
  const getTopTargetRef = useRef(getTopTarget);
  getTopTargetRef.current = getTopTarget;
  const resolveTopTarget = () => getTopTargetRef.current?.() ?? 0;
  const listScrollTopRef = useRef(0);
  const scrollLockRef = useRef<{ top: number; until: number } | null>(null);
  const applyingLockRef = useRef(false);
  const pendingResetRef = useRef(false);
  const savedAgentPickerScrollTopRef = useRef<number | null>(null);
  const pickingAgentPendingRef = useRef(false);
  const pickingAgentRef = useRef(pickingAgent);
  pickingAgentRef.current = pickingAgent;
  const searchOpenRef = useRef(searchOpen ?? false);
  if (searchOpen !== undefined) searchOpenRef.current = searchOpen;
  const wasPickingAgentRef = useRef(pickingAgent);
  const prevActiveKeyRef = useRef(activeKey);

  const applyScrollTop = (el: HTMLElement | null, top: number) => {
    if (!el || el.scrollTop === top) return;
    applyingLockRef.current = true;
    el.scrollTop = top;
    applyingLockRef.current = false;
  };

  useLayoutEffect(() => {
    if (pickingAgent && !wasPickingAgentRef.current) {
      wasPickingAgentRef.current = true;
      pickingAgentPendingRef.current = false;
      scrollLockRef.current = null;
      if (savedAgentPickerScrollTopRef.current === null) {
        savedAgentPickerScrollTopRef.current = listScrollTopRef.current;
      }
      applyScrollTop(scrollRef.current, resolveTopTarget());
      return;
    }
    if (!pickingAgent && wasPickingAgentRef.current) {
      wasPickingAgentRef.current = false;
      pickingAgentPendingRef.current = false;
      scrollLockRef.current = null;
      const restore = savedAgentPickerScrollTopRef.current;
      savedAgentPickerScrollTopRef.current = null;
      if (pendingResetRef.current) {
        pendingResetRef.current = false;
        const top = resolveTopTarget();
        applyScrollTop(scrollRef.current, top);
        if (!searchOpenRef.current) listScrollTopRef.current = top;
        return;
      }
      if (restore !== null) {
        applyScrollTop(scrollRef.current, restore);
        if (!searchOpenRef.current) listScrollTopRef.current = restore;
      }
    }
  }, [pickingAgent, scrollRef]);

  useLayoutEffect(() => {
    if (prevActiveKeyRef.current === activeKey) return;
    prevActiveKeyRef.current = activeKey;
    if (
      pickingAgentRef.current
      || pickingAgentPendingRef.current
      || searchOpenRef.current
      || pendingResetRef.current
    ) {
      return;
    }
    scrollLockRef.current = { top: listScrollTopRef.current, until: performance.now() + lockMs };
  }, [activeKey, lockMs]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (pendingResetRef.current) {
      pendingResetRef.current = false;
      scrollLockRef.current = null;
      applyScrollTop(el, resolveTopTarget());
      return;
    }
    const lock = scrollLockRef.current;
    if (!lock || !el) return;
    if (pickingAgentRef.current || searchOpenRef.current || performance.now() > lock.until) {
      scrollLockRef.current = null;
      return;
    }
    applyScrollTop(el, lock.top);
  });

  return useMemo<ChatListScrollController>(() => ({
    resetToTop: () => {
      const top = getTopTargetRef.current?.() ?? 0;
      scrollLockRef.current = null;
      savedAgentPickerScrollTopRef.current = null;
      listScrollTopRef.current = top;
      pendingResetRef.current = true;
      const el = scrollRef.current;
      if (el && el.scrollTop !== top) {
        applyingLockRef.current = true;
        el.scrollTop = top;
        applyingLockRef.current = false;
      }
    },
    beforeOpenAgentPicker: () => {
      scrollLockRef.current = null;
      pickingAgentPendingRef.current = true;
      savedAgentPickerScrollTopRef.current = scrollRef.current
        ? scrollRef.current.scrollTop
        : listScrollTopRef.current;
    },
    onSearchOpenChange: (open: boolean) => {
      searchOpenRef.current = open;
      scrollLockRef.current = null;
    },
    onScroll: (scrollTop: number) => {
      if (
        applyingLockRef.current
        || pickingAgentRef.current
        || pickingAgentPendingRef.current
        || searchOpenRef.current
      ) {
        return;
      }
      listScrollTopRef.current = scrollTop;
      // The person scrolled during the window: the lock follows them.
      if (scrollLockRef.current) scrollLockRef.current.top = scrollTop;
    },
    noteScroll: (scrollTop: number) => {
      listScrollTopRef.current = scrollTop;
      if (scrollLockRef.current) scrollLockRef.current.top = scrollTop;
    },
  }), [scrollRef]);
}
