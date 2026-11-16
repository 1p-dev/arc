import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { Search } from "lucide-react";
import { SidebarScopeRow } from "@/components/sidebar/recent-chats/SidebarScopeRow";
import { cn } from "@/lib/utils";
import { SIDEBAR_CHAT_SEARCH_LABEL, SidebarChatSearchField } from "./SidebarChatSearchField";
import { SIDEBAR_SEARCH_STEP_ITEMS, SidebarChatSearchResults, type SidebarChatSearchResultsProps } from "./SidebarChatSearchResults";

export interface SidebarChatSearchProps extends Omit<SidebarChatSearchResultsProps, "query" | "sectionRef" | "onLeaveTop"> {
  /** False where the list has no field (the Sidekick panel): the children are drawn as they are. */
  enabled: boolean;
  /** The field greys while the list is in selection mode, as the agent switcher does. */
  disabled?: boolean;
  /**
   * The agent switcher's list is open in the chat list's place: it covers the results as well (Frank, 2026-11-16:
   * "when i select all agents it should cover the search as well"), in the render that opens it. They wait, hidden,
   * and come back as it closes, so a pick there scopes the search the field already holds.
   */
  pickingAgent: boolean;
  /** The sidebar's menu is above the row, so the row starts with its hairline (SidebarScopeRow). */
  afterMenu: boolean;
  /** The agent switcher, at the row's left, under the field while the field is open. */
  rowPicker: ReactNode;
  /** The row's end, the filter's sliders, which the field never covers. */
  rowEnd: ReactNode;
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
 * The sidebar's chat search (Frank, 2026-11-15): the agent scope row, which this draws (Frank, 2026-11-16: the
 * agent switcher, then a search icon and the filter at the right), the field the icon opens over the row, and
 * while the field holds any text the results
 * in place of everything below it, as the agent switcher's list takes the chat list's place. The row's other
 * controls arrive as `rowPicker` and `rowEnd`, elements from the list, so a key does not render them again either. Emptied by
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
  afterMenu,
  rowPicker,
  rowEnd,
  children,
  ...results
}: SidebarChatSearchProps) {
  const [value, setValue] = useState("");
  const [expanded, setExpanded] = useState(false);
  // Spaces alone search for nothing, so they leave the list where it is.
  const open = enabled && value.trim() !== "";
  // The search icon opens the field over the row, up to the filter (Frank, 2026-11-16). It stays open while it holds
  // text; Escape or letting go while it is empty closes it back to the icon.
  const wide = expanded || value !== "";
  const inputRef = useRef<HTMLInputElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const resultsRef = useRef<HTMLElement>(null);
  const expand = useCallback(() => {
    // The field must be drawn before it can take the caret.
    flushSync(() => setExpanded(true));
    inputRef.current?.focus();
  }, []);
  const collapse = useCallback((returnFocus: boolean) => {
    flushSync(() => setExpanded(false));
    if (returnFocus) toggleRef.current?.focus();
  }, []);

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
      {/* One row (Frank, 2026-11-16): the agent switcher at the left, then the search icon and the filter's sliders
          at the right, focus running the same way. The icon opens the field leftwards over the row, up to the
          sliders, which stay in reach: its border 4px outside the sidebar's left column, so its glyph and text land
          on the columns the headings and the rows' words use. While it is open the switcher and the icon underneath
          are inert and hidden from assistive technology. The field's width eases over 200 ms, anchored at its right
          where the icon is, and the switcher fades in 150 ms (none under reduced motion); collapsed, the field
          is invisible, its last frame the icon's own box. */}
      <SidebarScopeRow afterMenu={afterMenu}>
        <div data-sidebar-scope-row-main className="relative flex h-[30px] min-w-0 flex-1 items-center gap-1">
          <div
            data-sidebar-agent-switcher-slot
            aria-hidden={wide || undefined}
            {...({ inert: wide ? "" : undefined } as Record<string, unknown>)}
            className={cn(
              "flex h-full min-w-0 flex-1 items-center transition-opacity duration-150 ease-out motion-reduce:transition-none",
              wide ? "opacity-0" : "opacity-100",
            )}
          >
            {rowPicker}
          </div>
          <button
            ref={toggleRef}
            type="button"
            data-sidebar-chat-search-toggle
            data-sidebar-touch-target
            aria-label={SIDEBAR_CHAT_SEARCH_LABEL}
            aria-expanded={wide}
            disabled={disabled}
            onClick={expand}
            {...({ inert: wide ? "" : undefined } as Record<string, unknown>)}
            // The filter's own trigger, beside it: 30px, 8px corners, the muted glyph that hover lifts.
            className={cn(
              "relative flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[8px] text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring disabled:cursor-default",
              wide && "invisible",
            )}
          >
            <Search className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
          <SidebarChatSearchField
            inputRef={inputRef}
            value={value}
            onChange={change}
            onClear={clear}
            disabled={disabled}
            onFocusChange={(focused) => {
              if (!focused && value === "") setExpanded(false);
            }}
            onCollapse={() => collapse(true)}
            // ArrowDown steps into the results, as the arrows step through them.
            onArrowDown={() => resultsRef.current?.querySelector<HTMLElement>(SIDEBAR_SEARCH_STEP_ITEMS)?.focus()}
            // Collapsed it is the icon's box less 3px at the left, so its glyph sits where the icon's does.
            className={cn(
              "absolute right-0 top-0 z-10 bg-sidebar duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
              wide ? "visible w-[calc(100%-5px)] transition-[width]" : "invisible w-[27px] transition-[width,visibility]",
            )}
          />
        </div>
        {rowEnd}
      </SidebarScopeRow>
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
}
