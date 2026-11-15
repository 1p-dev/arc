import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { SidebarChatSearchField } from "./SidebarChatSearchField";
import { SidebarChatSearchResults, type SidebarChatSearchResultsProps } from "./SidebarChatSearchResults";

export interface SidebarChatSearchProps extends Omit<SidebarChatSearchResultsProps, "query"> {
  /** False where the list has no field (the Sidekick panel): the children are drawn as they are. */
  enabled: boolean;
  /** The field greys while the list is in selection mode, as the agent switcher does. */
  disabled?: boolean;
  /**
   * The agent switcher's list is open in the chat list's place: it covers the field and the results as well
   * (Frank, 2026-11-16: "when i select all agents it should cover the search as well"), in the render that opens
   * it. Both wait, hidden, with their text, and come back as it closes, so a pick there scopes the search the field
   * already holds.
   */
  pickingAgent: boolean;
  /**
   * Told in the same event that the field gains its first character or loses its last, so the sidebar hides the
   * person's card in the same render as the rows below (Frank, 2026-11-15: "the user sticky bar at the bottom also
   * goes during search").
   */
  onOpenChange?: (open: boolean) => void;
  /**
   * The sidebar's one scroller. Hiding the list shortens it and the browser clamps its scroll, so the list's place
   * is kept as the search opens and put back as it empties.
   */
  scrollRef?: RefObject<HTMLElement>;
  /** The chat list below the field: Folders, Pinned and the day groups. */
  children: ReactNode;
}

/**
 * The sidebar's chat search (Frank, 2026-11-15): the field under the agent scope row, and while it holds any text
 * the results in place of everything below it, as the agent switcher's list takes the chat list's place. Emptied by
 * its ×, by Escape or by deleting, it gives the list back.
 *
 * The field's text is this component's own state, so a key re-renders the field and the results and nothing else:
 * the list is the same `children` element from one key to the next, which React does not render again. The list
 * and the results swap in the render that sets the text, never an effect later (ui-motion: "a view that takes
 * another's place swaps in one render"), and the list is hidden rather than unmounted, so it keeps its folders,
 * its pages and its place (B29). A chat opened from the results leaves the search where it is.
 */
export function SidebarChatSearch({
  enabled,
  disabled = false,
  pickingAgent,
  onOpenChange,
  scrollRef,
  children,
  ...results
}: SidebarChatSearchProps) {
  const [value, setValue] = useState("");
  // Spaces alone search for nothing, so they leave the list where it is.
  const open = enabled && value.trim() !== "";

  // The parent's callback is read through a ref, so `change` stays one function (as ProjectSelector reads its own).
  const openChange = useRef(onOpenChange);
  useLayoutEffect(() => {
    openChange.current = onOpenChange;
  });
  const openRef = useRef(false);
  const listScrollTop = useRef<number | null>(null);
  const change = useCallback((next: string) => {
    setValue(next);
    const nextOpen = next.trim() !== "";
    if (nextOpen !== openRef.current) {
      // Read before the commit that hides the list, while the scroll is still the list's.
      if (nextOpen) listScrollTop.current = scrollRef?.current?.scrollTop ?? null;
      openRef.current = nextOpen;
      openChange.current?.(nextOpen);
    }
  }, [scrollRef]);
  useLayoutEffect(() => {
    if (open || listScrollTop.current === null) return;
    if (scrollRef?.current) scrollRef.current.scrollTop = listScrollTop.current;
    listScrollTop.current = null;
  }, [open, scrollRef]);
  const clear = useCallback(() => change(""), [change]);
  // Leaving with the search open would leave the card hidden.
  useEffect(() => {
    const isOpen = openRef;
    const tell = openChange;
    return () => {
      if (isOpen.current) tell.current?.(false);
    };
  }, []);

  if (!enabled) return <>{children}</>;
  return (
    <>
      <div data-sidebar-chat-search-field-slot className={pickingAgent ? "hidden" : "contents"}>
        <SidebarChatSearchField value={value} onChange={change} onClear={clear} disabled={disabled} />
      </div>
      {open ? (
        <div data-sidebar-chat-search-panel className={pickingAgent ? "hidden" : "contents"}>
          <SidebarChatSearchResults query={value} {...results} />
        </div>
      ) : null}
      <div data-sidebar-chat-search-below className={open && !pickingAgent ? "hidden" : "contents"}>
        {children}
      </div>
    </>
  );
}
