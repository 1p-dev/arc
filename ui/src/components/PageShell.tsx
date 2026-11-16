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
  children: ReactNode;
  className?: string;
  padding?: string;
  scrollRef?: MutableRefObject<HTMLDivElement | null>;
}

export default function PageShell({
  pageHeader,
  stickyHeader,
  fullBleedHeader = false,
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
    if (!el || !hasStickyHeader) return;
    const onScroll = () => setIsStuck(el.scrollTop > 0);
    el.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => el.removeEventListener("scroll", onScroll);
  }, [hasStickyHeader]);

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
      className={`page-backdrop h-full overflow-auto scrollbar-none bg-background ${className}`}
    >
      {stickyHeader && (
        // No frost (private-repo/1p/plans/ui-shell/, the ruling against frost; mobile-shell section 03): once
        // the page scrolls under it the header is the page's own colour, opaque, with its shadow; at rest nothing
        // is under it, so it paints nothing and the page's wash runs on behind it, with no band.
        <div
          data-page-shell-sticky-header
          data-stuck={isStuck ? "" : undefined}
          className={`sticky top-0 z-20 transition-shadow ${isStuck ? "bg-background shadow-sm" : ""}`}
        >
          {fullBleedHeader ? stickyHeader : (
            <div data-page-shell-sticky-gutter className={`${widthClass} px-[var(--page-gutter)]`}>
              {stickyHeader}
            </div>
          )}
        </div>
      )}
      {pageHeader ? (
        <div className={`${widthClass} ${padding} pb-0`}>
          {pageHeader}
        </div>
      ) : null}
      <div className={`${widthClass} ${padding}`}>
        {children}
      </div>
    </div>
    <OverlayScrollbar scrollRef={internalRef} />
    </div>
  );
}
