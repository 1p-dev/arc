import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { SidebarScopeRow } from "@/components/sidebar/recent-chats/SidebarScopeRow";
import { cn } from "@/lib/utils";
import { SidebarChatSearchField } from "./SidebarChatSearchField";
import { SidebarChatSearchResults, type SidebarChatSearchResultsProps } from "./SidebarChatSearchResults";

export interface SidebarChatSearchProps extends Omit<SidebarChatSearchResultsProps, "query"> {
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
  /** The agent switcher, beside the field at rest and under it while the field is widened. */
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
 * The sidebar's chat search (Frank, 2026-11-15): the field at the head of the agent scope row, which this draws
 * (Frank, 2026-11-16: one row, the field, the agent switcher, the filter), and while it holds any text the results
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
  const [focused, setFocused] = useState(false);
  // Spaces alone search for nothing, so they leave the list where it is.
  const open = enabled && value.trim() !== "";
  // Focused or holding text, the field widens over the agent switcher, up to the filter (Frank, 2026-11-16: "the
  // search should expand over the agents when its active ... the search doesnt expand over the read icon though").
  // Empty and let go, it narrows back and the switcher returns.
  const wide = focused || value !== "";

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
      {/* One row (Frank, 2026-11-16): the field, the agent switcher, the filter's sliders, focus running the same
          way. At rest the field is about a third of the row, its border 4px outside the sidebar's left column, and
          the switcher has the rest up to the sliders. Widened, the field lies over the switcher, which fades and
          goes inert and hidden from assistive technology, and stops short of the sliders. The field is anchored at
          its left and grows to the right, so its glyph and its text never move; its width eases over 200 ms and
          the switcher fades in 150 ms (none under reduced motion). */}
      <SidebarScopeRow afterMenu={afterMenu}>
        <div data-sidebar-scope-row-main className="relative flex h-[30px] min-w-0 flex-1 items-center">
          <SidebarChatSearchField
            value={value}
            onChange={change}
            onClear={clear}
            disabled={disabled}
            onFocusChange={setFocused}
            className={cn(
              "absolute left-[5px] top-0 z-10 bg-sidebar transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
              wide ? "w-[calc(100%-5px)]" : "w-[40%]",
            )}
          />
          <div
            data-sidebar-agent-switcher-slot
            aria-hidden={wide || undefined}
            {...({ inert: wide ? "" : undefined } as Record<string, unknown>)}
            className={cn(
              "flex h-full min-w-0 flex-1 items-center pl-[calc(40%+9px)] transition-opacity duration-150 ease-out motion-reduce:transition-none",
              wide ? "opacity-0" : "opacity-100",
            )}
          >
            {rowPicker}
          </div>
        </div>
        {rowEnd}
      </SidebarScopeRow>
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
