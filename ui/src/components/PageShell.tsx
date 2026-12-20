import { useRef, useState, useEffect, useCallback, type ReactNode, type MutableRefObject } from "react";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { repaintThemeColour } from "@/lib/theme-colour";

interface PageShellProps {
  /** Overrides the page body's padding. Horizontal values should stay on
   *  --page-gutter so the body keeps lining up with the tab strip above it. */
  /** Page title block rendered immediately below the sticky submenu/controls. */
  pageHeader?: ReactNode;
  stickyHeader?: ReactNode;
  fullBleedHeader?: boolean;
  /**
   * Keeps the sticky strip and `pageHeader` pinned at the top while `children`
   * fills the remaining height as a flex column, for split-pane pages whose
   * panes scroll independently. Header spacing, wash and corner clearance stay
   * identical to the scrolling shell.
   */
  fillBody?: boolean;
  children: ReactNode;
  className?: string;
  padding?: string;
  scrollRef?: MutableRefObject<HTMLDivElement | null>;
}

export default function PageShell({
  pageHeader,
  stickyHeader,
  fullBleedHeader = false,
  fillBody = false,
  children,
  className = "",
  padding = "px-[var(--page-gutter)] py-10",
  scrollRef: externalScrollRef,
}: PageShellProps) {
  // Pages run the full width of the content area. The page body owns any
  // narrower measure it wants, so there is one shell behaviour rather than
  // three that drift.
  const widthClass = "w-full";
  const internalRef = useRef<HTMLDivElement>(null);

  const setRef = useCallback((el: HTMLDivElement | null) => {
    (internalRef as MutableRefObject<HTMLDivElement | null>).current = el;
    if (externalScrollRef) externalScrollRef.current = el;
  }, [externalScrollRef]);

  const [isStuck, setIsStuck] = useState(false);
  const hasStickyHeader = !!stickyHeader;

  useEffect(() => {
    const el = internalRef.current;
    if (!el || !hasStickyHeader || fillBody) {
      setIsStuck(false);
      return;
    }
    const onScroll = () => setIsStuck(el.scrollTop > 0);
    el.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => el.removeEventListener("scroll", onScroll);
  }, [hasStickyHeader, fillBody]);

  // On a phone a page with tabs of its own makes the top edge its band's card, which `theme-color` follows: paint it
  // again as the band comes and goes (lib/theme-colour.ts; mobile shell, the seam under the clock).
  useEffect(() => {
    if (!hasStickyHeader) return;
    repaintThemeColour();
    return () => repaintThemeColour();
  }, [hasStickyHeader]);

  return (
    <div className="relative h-full">
    <div
      ref={setRef}
      className={`page-backdrop h-full bg-background ${fillBody ? "flex min-h-0 flex-col overflow-hidden" : "overflow-auto scrollbar-none"} ${className}`}
    >
      {stickyHeader && (
        // No frost (private-repo/1p/plans/ui-shell/, the ruling against frost; mobile-shell section 03): once
        // the page scrolls under it the header is the page's own colour, opaque, with its shadow; at rest nothing
        // is under it, so it paints nothing and the page's wash runs on behind it, with no band.
        // The band is the page's first header row, under the status corner at the column's top right: inside it
        // --page-gutter-end is the gutter or the corner's width plus a gap, whichever is more (index.css), so every
        // strip and header row in it (this wrapper, ResponsiveTabHeader, a page's own row) ends clear of the icons.
        <div
          data-page-shell-sticky-header
          data-stuck={isStuck ? "" : undefined}
          className={`sticky top-0 z-20 ${fillBody ? "shrink-0 " : ""}transition-shadow ${isStuck ? "bg-background shadow-sm" : ""}`}
        >
          {fullBleedHeader ? stickyHeader : (
            <div data-page-shell-sticky-gutter className={`${widthClass} pl-[var(--page-gutter)] pr-[var(--page-gutter-end)]`}>
              {stickyHeader}
            </div>
          )}
        </div>
      )}
      {pageHeader ? (
        // With no sticky band the title block is the page's first header row, and the status corner floats over the
        // column's top right: from md up (the desktop corner; a phone's is in the frame's own row) it starts 40px
        // down, below the corner's band of 5px + 32px, whatever top padding the page asked for, so its actions never
        // stand beside the search button and the bell. Under a sticky band it follows the band, as given.
        <div className={`${fillBody ? "shrink-0 " : ""}${widthClass} ${padding} pb-0${hasStickyHeader ? "" : " md:pt-10"}`}>
          {pageHeader}
        </div>
      ) : null}
      <div className={fillBody ? `${widthClass} flex min-h-0 flex-1 flex-col` : `${widthClass} ${padding}`}>
        {children}
      </div>
    </div>
    {fillBody ? null : <OverlayScrollbar scrollRef={internalRef} />}
    </div>
  );
}
