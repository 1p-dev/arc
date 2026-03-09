import { useRef, useState, useEffect, useCallback, type ReactNode, type MutableRefObject } from "react";

interface PageShellProps {
  /** Optional sticky sub-header (tab bar, filters, etc.) pinned below the Layout header. */
  stickyHeader?: ReactNode;
  /** Render stickyHeader edge-to-edge instead of inside the max-w container. */
  fullBleedHeader?: boolean;
  /** Page body content. */
  children: ReactNode;
  /** Extra classes on the outer scroll container. */
  className?: string;
  /** Padding override -- defaults to "p-6". */
  padding?: string;
  /** Expose the scroll container element to parent. */
  scrollRef?: MutableRefObject<HTMLDivElement | null>;
}

/**
 * Standard page wrapper that provides its own scroll container.
 *
 * The Layout header is fixed; `<main>` fills the remaining viewport height
 * with `overflow-hidden`. PageShell sits inside `<main>` and handles its
 * own scrolling. Because the sticky sub-header is a direct child of this
 * scroll container, `position: sticky` works reliably.
 */
export default function PageShell({
  stickyHeader,
  fullBleedHeader = false,
  children,
  className = "",
  padding = "p-6",
  scrollRef: externalScrollRef,
}: PageShellProps) {
  const internalRef = useRef<HTMLDivElement>(null);

  const setRef = useCallback((el: HTMLDivElement | null) => {
    (internalRef as MutableRefObject<HTMLDivElement | null>).current = el;
    if (externalScrollRef) externalScrollRef.current = el;
  }, [externalScrollRef]);

  const scrollRef = internalRef;
  const [isStuck, setIsStuck] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickyHeader) return;

    const onScroll = () => setIsStuck(el.scrollTop > 0);
    el.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => el.removeEventListener("scroll", onScroll);
  }, [!!stickyHeader]);

  return (
    <div
      ref={setRef}
      style={{ scrollbarGutter: "stable" }}
      className={`h-full overflow-auto ${className}`}
    >
      {stickyHeader && (
        <div
          className={`sticky top-0 z-10 bg-background transition-shadow ${
            isStuck ? "shadow-sm" : ""
          }`}
        >
          {fullBleedHeader ? stickyHeader : (
            <div className="max-w-5xl mx-auto px-6">
              {stickyHeader}
            </div>
          )}
        </div>
      )}
      <div className={`max-w-5xl mx-auto ${padding}`}>
        {children}
      </div>
    </div>
  );
}
