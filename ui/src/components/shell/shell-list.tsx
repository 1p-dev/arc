/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useLayoutEffect, useMemo, useState, type ReactNode, type ReactPortal, type RefObject } from "react";
import { createPortal } from "react-dom";

/**
 * This page's list: what stands in the frame's list place, beside the app rail. The chat list is its standing content.
 * A page that wants something else there says so with `useShellList`; the frame (`SidebarFrame`) reads it with
 * `useShellListPlace`. The chat list stays mounted whatever a page asks for, so it never reloads.
 */

/** A list a page puts in the place, at the width it asks for (pixels, or a CSS width against the shell row). */
export interface ShellPageList {
  width: number | string;
  content: ReactNode;
}

/** Nothing said: the chat list. `"none"`: no list. A width: the page's own list, which it draws into the place itself. */
type ShellListChoice = "none" | { width: number | string } | undefined;

interface ShellListContextValue {
  list: ShellListChoice;
  setList: (next: (current: ShellListChoice) => ShellListChoice) => void;
  /** The element a page's own list is drawn into, while the frame shows one. */
  place: HTMLElement | null;
  setPlace: (place: HTMLElement | null) => void;
}

/** Outside a provider (a gallery or a test of the sidebar alone) the place holds the chat list. */
const ShellListContext = createContext<ShellListContextValue>({
  list: undefined,
  setList: () => {},
  place: null,
  setPlace: () => {},
});

export function ShellListProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<ShellListChoice>(undefined);
  const [place, setPlace] = useState<HTMLElement | null>(null);
  const value = useMemo(() => ({ list, setList, place, setPlace }), [list, place]);
  return <ShellListContext.Provider value={value}>{children}</ShellListContext.Provider>;
}

/** The frame's side: what the page asked for, and where the frame hands over the element for the page's own list. */
export function useShellListPlace(): Pick<ShellListContextValue, "list" | "setPlace"> {
  return useContext(ShellListContext);
}

/**
 * A page's say over the list beside it, while the page is on: nothing for the chat list, `"none"` for no list, or a
 * list of its own. The page draws what this returns anywhere in its own tree: its list lands in the frame's place and
 * keeps the page's state and contexts. A layout effect, so the frame changes before the browser paints. One page at a
 * time has a say; leaving gives the place back to the chat list.
 *
 * React hands a press in the page's list to the page, not to the column it lands in, so the frame listens for one on the
 * column itself to pin a floating list (`SidebarFrame`).
 */
export function useShellList(list?: "none" | ShellPageList): ReactPortal | null {
  const { setList, place } = useContext(ShellListContext);
  const own = typeof list === "object" ? list : null;
  const none = list === "none";
  const width = own?.width;
  useLayoutEffect(() => {
    const choice: ShellListChoice = none ? "none" : width === undefined ? undefined : { width };
    if (choice === undefined) return;
    setList(() => choice);
    return () => setList((current) => (current === choice ? undefined : current));
  }, [none, setList, width]);
  return own && place ? createPortal(own.content, place) : null;
}

/**
 * Whether a page and the list beside it have at least `min` pixels together, kept current as they resize. False until
 * measured. A page that puts its own list in the place asks this and not its own width: that width shrinks by the list
 * the moment the list is there, so the answer would undo itself.
 */
export function usePageWithListAtLeast(page: RefObject<HTMLElement | null>, min: number): boolean {
  const { place } = useContext(ShellListContext);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const el = page.current;
    if (!el) return;
    const measure = () => {
      // Hidden or floating, the list takes nothing from the page.
      const column = place?.closest<HTMLElement>("[data-sidebar-state='pinned']");
      const beside = column ? column.getBoundingClientRect().width : 0;
      // Rounded: two fractions of a pixel must not add up to just under the limit.
      setWide(Math.round(el.getBoundingClientRect().width + beside) >= min);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [page, min, place]);
  return wide;
}
