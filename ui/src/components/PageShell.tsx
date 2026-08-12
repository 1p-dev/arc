import { useRef, useState, useEffect, useCallback, type CSSProperties, type ReactNode, type MutableRefObject } from "react";

interface PageShellProps {
  /** Page title block rendered immediately below the sticky submenu/controls. */
  pageHeader?: ReactNode;
  stickyHeader?: ReactNode;
  fullBleedHeader?: boolean;
  children: ReactNode;
  className?: string;
  padding?: string;
  scrollRef?: MutableRefObject<HTMLDivElement | null>;
  maxWidth?: "default" | "wide" | "full";
}

const BACKDROP_STYLE: CSSProperties = {
  scrollbarGutter: "stable",
  backgroundImage:
    "radial-gradient(1200px 600px at 100% 0%, hsl(var(--brand-icon) / 0.08), transparent 60%), radial-gradient(900px 700px at 0% 100%, hsl(var(--brand-icon) / 0.05), transparent 55%)",
};

export default function PageShell({
  pageHeader,
  stickyHeader,
  fullBleedHeader = false,
  children,
  className = "",
  padding = "p-6",
  scrollRef: externalScrollRef,
  maxWidth = "default",
}: PageShellProps) {
  const widthClass = maxWidth === "full" ? "w-full" : maxWidth === "wide" ? "max-w-7xl mx-auto" : "max-w-5xl mx-auto";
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

  return (
    <div
      ref={setRef}
      style={BACKDROP_STYLE}
      className={`h-full overflow-auto bg-background ${className}`}
    >
      {stickyHeader && (
        <div
          data-page-shell-sticky-header
          className={`sticky top-0 z-20 bg-background/85 backdrop-blur-md transition-shadow ${
            isStuck ? "shadow-sm" : ""
          }`}
        >
          {fullBleedHeader ? stickyHeader : (
            <div className={`${widthClass} px-6`}>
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
  );
}
