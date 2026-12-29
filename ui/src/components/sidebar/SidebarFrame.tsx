import { useEffect, useLayoutEffect, useRef, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { useShellListPlace } from "@/components/shell/shell-list";
import { usePresentation } from "@/contexts/PresentationContext";
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_WIDTH_STORAGE_KEY, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { useSidebarPeek, type SidebarPeekOptions } from "@/hooks/useSidebarPeek";
import { useWindowAtMost } from "@/hooks/useWindowAtMost";
import { SIDEKICK_PEEKING_ATTR, SIDEKICK_TIGHT_ATTR } from "@/lib/sidekick-desktop-window";
import { cn } from "@/lib/utils";
import { SidebarResizeSeam } from "./SidebarResizeSeam";
import { SidebarToggle } from "./SidebarToggle";
import { pageHasChatList } from "./page-chat-list";

/** The one icon's holder: 10px down, in the chat's 52px lane and over the title row. */
const TOGGLE_HOLDER_CLASS =
  "absolute left-3 top-0 z-50 translate-y-2.5 transition-transform duration-200 ease-out motion-reduce:transition-none";
/** While tabs hold the sidebar's room the chat has the pages' 43px header band, so the icon centres on it as the
 *  corner does (--shell-bell-top), sliding there by transform. */
const TOGGLE_HOLDER_BAND_CLASS = `${TOGGLE_HOLDER_CLASS} md:translate-y-[var(--shell-bell-top)]`;

/** `left-3` in the holder's class, and the icon's own width on the desktop (SidebarToggle). */
const TOGGLE_LEFT_PX = 12;
const TOGGLE_PX = 30;
/**
 * On the app rail the icon stands over the middle of its entries, which is the strip without its hairline. Whole pixels,
 * or the glyph would blur. By transform, so that it slides when the rail goes and comes.
 */
const toggleOnRail = (railWidth: number) =>
  ({ "--tw-translate-x": `${Math.round((railWidth - 1 - TOGGLE_PX) / 2) - TOGGLE_LEFT_PX}px` }) as CSSProperties;

/** With tabs open beside a chat in a window this narrow, the chat's column has no room for a rail beside it. */
export const RAIL_TIGHT_MAX_PX = 1280;

export interface SidebarFrameProps {
  /** What stands in the app rail's place, at the far left, and its width. With nothing in it the place takes no room. */
  rail?: { width: number; content: ReactNode };
  /** The chat list's column: what stands in the list's place unless the page says otherwise (`useShellList`). */
  children: ReactNode;
  /** The list is off the page: by the person's choice, for a job's own page, or while tabs hold its room. */
  hidden: boolean;
  onClickCapture: (event: MouseEvent<HTMLElement>) => void;
}

/**
 * The two places at the left of the desktop's page frame, side by side in the shell row: the app rail's, and the
 * list's. Hiding, floating and the dragged width are the list's place's alone, whatever stands in it, so the rail's is
 * outside the aside and stands still.
 *
 * With a rail in place only the chats' own pages have the chat list beside it, unless the page says otherwise; the list
 * then waits off the page, still mounted. The rail leaves in one case, tight space: it goes with the list, and the icon
 * floats the two out as one piece.
 */
export function SidebarFrame({ rail, children, hidden, onClickCapture }: SidebarFrameProps) {
  const { overrideHidden, previewActive, peeking, setPeeking, setHidden, sidebarWidth, setSidebarWidth } = useSidebarCollapse();
  const desktopWindow = Boolean(usePresentation().desktop);
  const { list, setPlace } = useShellListPlace();
  const { pathname } = useLocation();
  const narrow = useWindowAtMost(RAIL_TIGHT_MAX_PX);
  const pageList = typeof list === "object" ? list : null;
  const noList = list === "none" || (rail !== undefined && list === undefined && !pageHasChatList(pathname));
  // `previewActive` is the tabs' alone (the side chat hides the list too, but leaves the rail) and is there from the first
  // render of a chat that had tabs, so the rail is never drawn first and then taken away.
  const tight = rail !== undefined && !noList && !pageList && overrideHidden && previewActive && narrow;
  const away = hidden || noList;
  const out = hidden && !noList && peeking;
  // A list that floats does not outlive the page it stood beside.
  useLayoutEffect(() => {
    if (noList) setPeeking(false);
  }, [noList, setPeeking]);
  // Expose tight & peek state to the Sidekick desktop window stylesheet only when hosted there.
  useLayoutEffect(() => {
    if (!desktopWindow) return;
    const root = document.documentElement;
    root.setAttribute(SIDEKICK_TIGHT_ATTR, tight ? "1" : "0");
    root.setAttribute(SIDEKICK_PEEKING_ATTR, out ? "1" : "0");
    return () => {
      root.removeAttribute(SIDEKICK_TIGHT_ATTR);
      root.removeAttribute(SIDEKICK_PEEKING_ATTR);
    };
  }, [desktopWindow, tight, out]);
  // In tight space the rail and the list travel the same way, so they slide as one piece.
  const railWidth = rail?.width ?? 0;
  const gone = tight && !out ? ({ "--tw-translate-x": `${-(railWidth + sidebarWidth)}px` } as CSSProperties) : undefined;
  // The one icon and the aside, for the peek controller (rulings 15 to 17).
  const iconRef = useRef<HTMLButtonElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  // A press in a floating list pins it. `onClickCapture` does that for the chat list; a page's own list is drawn from the
  // page (`useShellList`), so React hands its presses to the page and only the element itself sees them here.
  const pinsPageList = pageList !== null && hidden && !overrideHidden;
  useEffect(() => {
    const aside = asideRef.current;
    if (!aside || !pinsPageList) return;
    const pin = () => setHidden(false);
    aside.addEventListener("click", pin, true);
    return () => aside.removeEventListener("click", pin, true);
  }, [pinsPageList, setHidden]);
  return (
    <>
      {/* The one icon (ruling 19): over the title row's left end while the
          sidebar is pinned, at the page's top left while it is hidden, the
          same spot in both, above the aside so a peek slides in under it.
          The peek controller watches it (rulings 15 to 17). The holder
          carries the position: the toggle's own `shell-backed` rule
          (index.css, after the utilities) makes the button
          `position: relative`, which beats `absolute` on the button and
          would put it in the row's flow, 32px in front of the aside. */}
      <div
        data-sidebar-toggle-holder
        className={overrideHidden && previewActive && (!rail || tight) ? TOGGLE_HOLDER_BAND_CLASS : TOGGLE_HOLDER_CLASS}
        // In tight space it floats over the chat, and stays there while the rail is out, under the pointer resting on it.
        style={rail && !tight ? toggleOnRail(railWidth) : undefined}
      >
        <SidebarToggle ref={iconRef} idle={noList} onRail={rail !== undefined && !tight} />
      </div>
      {/* Over the list's place, so that a floating list slides out from under the rail's edge. */}
      {rail ? (
        <div
          ref={railRef}
          data-shell-rail-place={tight ? (out ? "peek" : "hidden") : "pinned"}
          aria-hidden={tight && !out ? true : undefined}
          {...({ inert: tight && !out ? "" : undefined } as Record<string, unknown>)}
          className={cn(
            "z-[45] hidden h-full shrink-0 md:flex",
            tight
              ? "absolute bottom-0 left-0 top-0 translate-x-0 transition-transform [transition-duration:160ms] ease-out motion-reduce:transition-none"
              : "relative",
          )}
          style={{ width: railWidth, ...gone }}
        >
          {desktopWindow ? (
            <div
              data-sidekick-drag=""
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-[var(--sidekick-titlebar-h,48px)]"
            />
          ) : null}
          {rail.content}
        </div>
      ) : null}
      {noList ? null : (
        <SidebarPeekController iconRef={iconRef} asideRef={asideRef} {...(rail ? { railRef, railFloats: tight } : {})} />
      )}
      {/* The aside stays mounted in every state: pinned it is in the flow
          with its drag seam; hidden it is off the left edge of the shell
          row, out of the tab order; peeking it slides over the page on the
          floating tier (rulings 14 to 17, the mock's .hidden-side). While
          tabs hold its room (B10) it is hidden and only floats. On a page
          with no list it waits in the hidden one's place, with no slide. */}
      <aside
        ref={asideRef}
        data-sidebar-navigation-scope
        data-sidebar-state={away ? (out ? "peek" : "hidden") : "pinned"}
        aria-hidden={away && !out ? true : undefined}
        {...({ inert: away && !out ? "" : undefined } as Record<string, unknown>)}
        className={cn(
          "hidden h-full shrink-0 flex-col overflow-hidden bg-sidebar text-sidebar-foreground md:flex",
          away
            ? "absolute bottom-0 left-0 top-0 z-40 transition-transform [transition-duration:160ms] ease-out motion-reduce:transition-none"
            : "relative z-20 border-r border-sidebar-border",
          away && !out && "-translate-x-full",
          out && "translate-x-0 shadow-floating",
          noList && "transition-none",
        )}
        style={{ width: pageList ? pageList.width : sidebarWidth, ...(rail && away ? { left: railWidth } : {}), ...gone }}
        onClickCapture={onClickCapture}
      >
        {/* Hidden, not unmounted, while a page has a list of its own here: the chat list never reloads. */}
        <div data-shell-chat-list className={pageList ? "hidden" : "contents"}>{children}</div>
        {pageList ? <div ref={setPlace} data-shell-page-list className="flex min-h-0 flex-1 flex-col" /> : null}
        {/* The floating scrollbar uses z-30. Keep the outer 4px seam above
            it so resizing remains available while leaving the inner track
            draggable. A keyboard reaches it too: the last stop in the
            sidebar, a separator the arrow keys move. */}
        {!away && !pageList && (
          <SidebarResizeSeam
            label="Resize the sidebar"
            width={sidebarWidth}
            setWidth={setSidebarWidth}
            storageKey={SIDEBAR_WIDTH_STORAGE_KEY}
            min={SIDEBAR_MIN_WIDTH}
            max={SIDEBAR_MAX_WIDTH}
          />
        )}
      </aside>
    </>
  );
}

/**
 * Runs the peek controller (useSidebarPeek) for the desktop presentation only:
 * the drawer has no icon to rest on and no hidden state to peek from.
 */
function SidebarPeekController(options: SidebarPeekOptions) {
  useSidebarPeek(options);
  return null;
}
