import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { SidebarQuickFilters, type SidebarQuickFiltersProps } from "@/components/sidebar/recent-chats/SidebarQuickFilters";
import { usePresentation } from "@/contexts/PresentationContext";
import { SidebarChatSearchField } from "./SidebarChatSearchField";
import { SIDEBAR_SEARCH_STEP_ITEMS, SidebarChatSearchResults, type SidebarChatSearchResultsProps } from "./SidebarChatSearchResults";

export interface SidebarChatSearchProps extends Omit<SidebarChatSearchResultsProps, "query" | "sectionRef" | "onLeaveTop"> {
  /** False where the list has no field (the Sidekick panel): the children are drawn as they are. */
  enabled: boolean;
  /** The field greys while the agents load and while the list is in selection mode. */
  disabled?: boolean;
  /**
   * The list of agents is open in the chat list's place: it covers the results as well,
   * in the render that opens it. They wait, hidden, and come
   * back as it closes, so a pick there scopes the search the field already holds.
   */
  pickingAgent: boolean;
  /** The filter's sliders, at the box's right end. */
  filterMenu: ReactNode;
  quickFilters: SidebarQuickFiltersProps;
  /**
   * Told in the same event that the field gains its first character or loses its last, so the sidebar hides the
   * person's card in the same render as the rows below (Frank, 2026-11-15: "the user sticky bar at the bottom also
   * goes during search").
   */
  onOpenChange?: (open: boolean) => void;
  /** Told the list's scroll position once clearing the search puts it back. */
  onScrollRestored?: (scrollTop: number) => void;
  /**
   * The sidebar's one scroller. Hiding the list shortens it and the browser clamps its scroll, so the list's place
   * is kept as the search opens and put back as it empties.
   */
  scrollRef?: RefObject<HTMLElement>;
  /** Wraps the scrollable body (results and list) below the fixed search box and quick filters. */
  wrapBody?: (body: ReactNode) => ReactNode;
  /**
   * Optional content above the search box and filters that scrolls away before they pin at the scroller's top
   * (Compact Sidebar's page menu and divider). When omitted (the ribbon), the search box and filters stay fixed
   * outside `wrapBody`.
   */
  aboveTop?: ReactNode;
  /**
   * Desktop with the app rail: the control at the right of the single top row (New chat pencil). When set, the search
   * box itself forms the 52px top row, indented past the sidebar toggle icon at the left.
   */
  topRowEnd?: ReactNode;
  /** The chat list below the field: Folders, Pinned and the day groups. */
  children: ReactNode;
}

/**
 * The top of the chat list: the search box, always there, with the filter in it, and the quick
 * filters under it. While the box holds any text the results take the place of everything below. Emptied by its ×, by
 * Escape or by deleting, it gives the list back.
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
  onScrollRestored,
  scrollRef,
  wrapBody,
  aboveTop,
  topRowEnd,
  filterMenu,
  quickFilters,
  children,
  ...results
}: SidebarChatSearchProps) {
  const desktopWindow = Boolean(usePresentation().desktop);
  const [value, setValue] = useState("");
  // Spaces alone search for nothing, so they leave the list where it is.
  const open = enabled && value.trim() !== "";
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLElement>(null);
  const aboveTopRef = useRef<HTMLDivElement>(null);
  // The parent's callbacks and `aboveTop` presence are read through refs so effects depend only on search open/close.
  const hasAboveTop = Boolean(aboveTop);
  const openChange = useRef(onOpenChange);
  const scrollRestored = useRef(onScrollRestored);
  const hasAboveTopRef = useRef(hasAboveTop);
  useLayoutEffect(() => {
    openChange.current = onOpenChange;
    scrollRestored.current = onScrollRestored;
    hasAboveTopRef.current = hasAboveTop;
  });
  const openRef = useRef(false);
  const listScrollTop = useRef<number | null>(null);
  // If the picked agent changes while search is open, the restored list belongs to the new agent and starts at 0.
  const prevScopeAgent = useRef(results.scope.agentId);
  if (prevScopeAgent.current !== results.scope.agentId) {
    prevScopeAgent.current = results.scope.agentId;
    if (openRef.current && listScrollTop.current !== null) {
      listScrollTop.current = 0;
    }
  }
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
    if (open) {
      if (scrollRef?.current) {
        // When `aboveTop` sits above a sticky list top, keep the search box pinned if already scrolled past the menu
        // instead of jumping it down under the pointer; at scrollTop 0 keep the menu in view.
        scrollRef.current.scrollTop = hasAboveTopRef.current
          ? Math.min(listScrollTop.current ?? scrollRef.current.scrollTop, aboveTopRef.current?.offsetHeight ?? 0)
          : 0;
      }
      return;
    }
    if (listScrollTop.current === null) return;
    const restore = listScrollTop.current;
    if (scrollRef?.current) scrollRef.current.scrollTop = restore;
    scrollRestored.current?.(restore);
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

  if (!enabled) return <>{wrapBody ? wrapBody(children) : children}</>;
  const body = (
    <>
      {open ? (
        <div data-sidebar-chat-search-panel className={pickingAgent ? "hidden" : "contents"}>
          <SidebarChatSearchResults query={value} {...results} sectionRef={resultsRef} onLeaveTop={() => inputRef.current?.focus()} />
        </div>
      ) : null}
      <div data-sidebar-chat-search-below className={open && !pickingAgent ? "hidden" : "contents"}>
        {children}
      </div>
    </>
  );
  const searchField = (
    <SidebarChatSearchField
      inputRef={inputRef}
      value={value}
      onChange={change}
      onClear={clear}
      disabled={disabled}
      // ArrowDown steps into the results, as the arrows step through them.
      onArrowDown={() => resultsRef.current?.querySelector<HTMLElement>(SIDEBAR_SEARCH_STEP_ITEMS)?.focus()}
      end={filterMenu}
    />
  );
  const listTop = (
    <div
      data-sidebar-list-top
      className={aboveTop ? "sticky top-0 z-20 bg-sidebar pt-1.5 pb-0.5" : "relative z-10 shrink-0 bg-sidebar"}
    >
      {topRowEnd ? (
        <div
          data-sidebar-search-row=""
          data-sidekick-drag={desktopWindow ? "" : undefined}
          className="flex h-[52px] items-center gap-1.5 bg-sidebar pl-12 pr-2.5"
        >
          <div className="min-w-0 flex-1" data-sidekick-no-drag={desktopWindow ? "" : undefined}>
            {searchField}
          </div>
          {topRowEnd}
        </div>
      ) : (
        <div className="px-2">{searchField}</div>
      )}
      <SidebarQuickFilters {...quickFilters} searching={open} />
    </div>
  );
  if (aboveTop) {
    const content = (
      <>
        <div ref={aboveTopRef} data-sidebar-above-list-top>
          {aboveTop}
        </div>
        {listTop}
        {body}
      </>
    );
    return <>{wrapBody ? wrapBody(content) : content}</>;
  }
  return (
    <>
      {/* Fixed above the scroller on its own opaque fill (`bg-sidebar`), painted after the scroller (`relative z-10`)
          so the focused search field's caret layer never turns the list beneath it grey on Windows. */}
      {listTop}
      {wrapBody ? wrapBody(body) : body}
    </>
  );
}
