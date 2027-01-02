import { useEffect, useLayoutEffect, useRef, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { useShellListPlace } from "@/components/shell/shell-list";
import { setCornerInbox } from "@/components/shell/corner-page-slot";
import { usePresentation } from "@/contexts/PresentationContext";
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_WIDTH_STORAGE_KEY, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { useSidebarPeek, type SidebarPeekOptions } from "@/hooks/useSidebarPeek";
import { useWindowAtMost } from "@/hooks/useWindowAtMost";
import { SIDEKICK_PEEKING_ATTR, SIDEKICK_TIGHT_ATTR } from "@/lib/sidekick-desktop-window";
import { cn } from "@/lib/utils";
import { SidebarPanelHolder, type SidebarPanel } from "./SidebarPanelHolder";
import { SidebarResizeSeam } from "./SidebarResizeSeam";
import { SidebarToggle } from "./SidebarToggle";
import { pageHasChatList } from "./page-chat-list";

export type { SidebarPanel } from "./SidebarPanelHolder";

/** The one icon's holder: 10px down, in the chat's 52px lane and over the title row. */
const TOGGLE_HOLDER_CLASS =
  "absolute left-3 top-0 z-50 translate-y-2.5 transition-transform duration-200 ease-out motion-reduce:transition-none";
/** While tabs hold the sidebar's room the chat has the pages' 43px header band, so the icon centres on it as the
 *  corner does (--shell-bell-top), sliding there by transform. */
const TOGGLE_HOLDER_BAND_CLASS = `${TOGGLE_HOLDER_CLASS} md:translate-y-[var(--shell-bell-top)]`;

/** `left-3` in the holder's class, and the icon's inset past the app rail's right edge. */
const TOGGLE_LEFT_PX = 12;
const TOGGLE_PAST_RAIL_PX = 10;
/**
 * Beside the app rail the icon stands at the top left of the list's column, 10px past the rail's right edge. Whole
 * pixels, or the glyph would blur. By transform, so that it slides smoothly in tight space when the rail comes and goes.
 */
const toggleBesideRail = (railWidth: number) =>
  ({ "--tw-translate-x": `${railWidth + TOGGLE_PAST_RAIL_PX - TOGGLE_LEFT_PX}px` }) as CSSProperties;

/** With tabs open beside a chat in a window this narrow, the chat's column has no room for a rail beside it. */
export const RAIL_TIGHT_MAX_PX = 1280;

export interface SidebarFrameProps {
  /** What stands in the app rail's place, at the far left, and its width. With nothing in it the place takes no room. */
  rail?: { width: number; content: ReactNode };
  /** A panel standing in the list's place (beside the app rail, or covering Compact Sidebar from left 0). */
  panel?: SidebarPanel | null;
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
export function SidebarFrame({ rail, panel = null, children, hidden, onClickCapture }: SidebarFrameProps) {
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
  const panelOpen = panel !== null;
  const away = hidden || noList;
  const out = hidden && !noList && peeking;
  // In tight space the rail stays out beside an open panel so the panel never floats without its ribbon.
  const railOut = out || (tight && panelOpen);
  const showToggle = !panelOpen && (rail === undefined || !noList);
  const toggleAtFarLeft = tight && !out;
  const toggleFloating = overrideHidden && (!rail || toggleAtFarLeft);
  // A list that floats does not outlive the page it stood beside.
  useLayoutEffect(() => {
    if (noList) setPeeking(false);
  }, [noList, setPeeking]);
  // Opening a panel over a peeking list outside tight space ends the list's peek so it stays hidden after close.
  useLayoutEffect(() => {
    if (panelOpen && !tight && peeking) setPeeking(false);
  }, [panelOpen, tight, peeking, setPeeking]);
  // Expose tight & peek state to the Sidekick desktop window stylesheet only when hosted there.
  useLayoutEffect(() => {
    if (!desktopWindow) return;
    const root = document.documentElement;
    root.setAttribute(SIDEKICK_TIGHT_ATTR, tight ? "1" : "0");
    root.setAttribute(SIDEKICK_PEEKING_ATTR, railOut ? "1" : "0");
    return () => {
      root.removeAttribute(SIDEKICK_TIGHT_ATTR);
      root.removeAttribute(SIDEKICK_PEEKING_ATTR);
    };
  }, [desktopWindow, tight, railOut]);
  // In tight space the rail and the list travel the same way, so they slide as one piece.
  const railWidth = rail?.width ?? 0;
  const railGone = tight && !railOut ? ({ "--tw-translate-x": `${-(railWidth + sidebarWidth)}px` } as CSSProperties) : undefined;
  const asideGone = tight && !out ? ({ "--tw-translate-x": `${-(railWidth + sidebarWidth)}px` } as CSSProperties) : undefined;
  // The one icon and the aside, for the peek controller (rulings 15 to 17).
  const iconRef = useRef<HTMLButtonElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  // A press in a floating list pins it. `onClickCapture` does that for the chat list; a page's own list is drawn from the
  // page (`useShellList`), so React hands its presses to the page and only the element itself sees them here.
  const pinsPageList = pageList !== null && hidden && !overrideHidden && !panelOpen;
  useEffect(() => {
    const aside = asideRef.current;
    if (!aside || !pinsPageList) return;
    const pin = () => setHidden(false);
    aside.addEventListener("click", pin, true);
    return () => aside.removeEventListener("click", pin, true);
  }, [pinsPageList, setHidden]);
  // Hand the corner the one fact it needs so the Inbox icon shows only where neither the rail nor Compact Sidebar does:
  // tight space hides the rail (unless a panel holds it out), and Compact Sidebar hides or is covered by a panel.
  const cornerInbox = rail !== undefined ? tight && !panelOpen : away || panelOpen;
  useLayoutEffect(() => {
    setCornerInbox(cornerInbox);
  }, [cornerInbox]);
  useLayoutEffect(() => () => setCornerInbox(false), []);
  return (
    <>
      {/* The one icon (ruling 19): at the top left of the list's column (10px past the rail), same spot whether the
          list is pinned, hidden or floating. Not shown on a page with no list, nor while a panel covers or floats in
          the list's place. In tight space it floats at the far left while hidden and slides over the list when the
          ribbon comes out, so it never covers the logo. */}
      {showToggle ? (
        <div
          data-sidebar-toggle-holder
          data-sidebar-toggle-floating={toggleFloating ? "" : undefined}
          className={overrideHidden && previewActive && (!rail || !out) ? TOGGLE_HOLDER_BAND_CLASS : TOGGLE_HOLDER_CLASS}
          style={rail && !toggleAtFarLeft ? toggleBesideRail(railWidth) : undefined}
        >
          <SidebarToggle ref={iconRef} idle={noList} onRail={rail !== undefined && !toggleAtFarLeft} />
        </div>
      ) : null}
      {/* Over the list's place, so that a floating list or panel slides out from under the rail's edge. */}
      {rail ? (
        <div
          ref={railRef}
          data-shell-rail-place={tight ? (railOut ? "peek" : "hidden") : "pinned"}
          aria-hidden={tight && !railOut ? true : undefined}
          {...({ inert: tight && !railOut ? "" : undefined } as Record<string, unknown>)}
          className={cn(
            "z-[45] hidden h-full shrink-0 md:flex",
            tight
              ? "absolute bottom-0 left-0 top-0 translate-x-0 transition-transform [transition-duration:160ms] ease-out motion-reduce:transition-none"
              : "relative",
          )}
          style={{ width: railWidth, ...railGone }}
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
      {noList || panelOpen ? null : (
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
        aria-hidden={(away && !out) || panelOpen ? true : undefined}
        {...({ inert: (away && !out) || panelOpen ? "" : undefined } as Record<string, unknown>)}
        className={cn(
          "hidden h-full shrink-0 flex-col overflow-hidden bg-sidebar text-sidebar-foreground md:flex",
          away
            ? "absolute bottom-0 left-0 top-0 z-40 transition-transform [transition-duration:160ms] ease-out motion-reduce:transition-none"
            : "relative z-20 border-r border-sidebar-border",
          away && !out && "-translate-x-full",
          out && "translate-x-0 shadow-floating",
          noList && "transition-none",
        )}
        style={{ width: pageList ? pageList.width : sidebarWidth, ...(rail && away ? { left: railWidth } : {}), ...asideGone }}
        onClickCapture={onClickCapture}
      >
        {/* Hidden, not unmounted, while a page has a list of its own here: the chat list never reloads. */}
        <div data-shell-chat-list className={pageList ? "hidden" : "contents"}>{children}</div>
        {pageList ? <div ref={setPlace} data-shell-page-list className="flex min-h-0 flex-1 flex-col" /> : null}
        {/* The floating scrollbar uses z-30. Keep the outer 4px seam above
            it so resizing remains available while leaving the inner track
            draggable. A keyboard reaches it too: the last stop in the
            sidebar, a separator the arrow keys move. */}
        {!away && !pageList && !panelOpen && (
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
      {panelOpen && panel ? (
        <SidebarPanelHolder
          panel={panel}
          railWidth={railWidth}
          width={sidebarWidth}
          mode={away ? "float" : "cover"}
          elevated={away || pageList !== null}
        />
      ) : null}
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
