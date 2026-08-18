/**
 * When the assist panel mounts.
 *
 * The panel and its chunk stay unloaded until the chat is actually opened, so
 * a page load never pays for a panel nobody asked for.
 *
 * This lives beside the panel deliberately. It used to sit in App.tsx, where a
 * stale `isMobile` gate outlived the two inside the panel itself: removing
 * those two left the chat still drawing nothing, because this wrapper returned
 * null before the panel was ever mounted. One home for "does the panel render"
 * means the next answer cannot drift away from the panel it governs.
 */
import { Suspense, useEffect } from "react";
import { useIsMobile } from "@/hooks/use-mobile";
import { isAdminPath } from "@/lib/admin-routes";
import { LazySiteAssistPanel, preloadSiteAssistPanel } from "./panel-chunk";
import { useSiteAssist } from "./SiteAssistContext";

/**
 * The panel's frame, standing in while its chunk loads: same geometry, same
 * title bar, empty. The chunk is normally preloaded at idle, so this shows only
 * on a hard load straight into Admin -- where it is the difference between the
 * frame being on the first paint and a bare column gap.
 *
 * The title is deliberately blank. Guessing it here meant a placeholder title
 * that could differ from the real one a frame later; the panel fades its own in
 * when it mounts.
 *
 * Reads window.location rather than useLocation: this renders inside a Suspense
 * fallback that must not require a Router, and a one-frame placeholder has
 * nothing to stay reactive to.
 */
function PanelFramePlaceholder() {
  const { widthPx, presentation } = useSiteAssist();
  const isMobile = useIsMobile();
  if (isMobile) return null;
  const topbarOffset = isAdminPath(window.location.pathname) ? "0px" : "var(--topbar-height)";
  const top = presentation === "push"
    ? "var(--debug-panel-h, 0px)"
    : `calc(var(--debug-panel-h, 0px) + ${topbarOffset})`;
  return (
    <aside
      aria-hidden
      className="fixed right-0 bottom-0 z-40 flex flex-col bg-card border-l border-border"
      style={{ width: widthPx, top }}
    >
      <div className="h-[calc(var(--subtab-height)+1px)] shrink-0 bg-primary/5 border-b border-border" />
    </aside>
  );
}

export function DeferredSiteAssistPanel() {
  const { isOpen } = useSiteAssist();

  // Fetched during idle, not on first paint. Entering Admin opens the panel in
  // the same commit as the route change, so the chunk has to be in hand by
  // then or the reserved column would sit empty until it landed.
  useEffect(() => {
    const idle = window.requestIdleCallback;
    const start = () => { void preloadSiteAssistPanel(); };
    if (typeof idle === "function") {
      const handle = idle(start, { timeout: 3_000 });
      return () => window.cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(start, 1_500);
    return () => window.clearTimeout(timer);
  }, []);

  if (!isOpen) return null;

  return (
    <Suspense fallback={<PanelFramePlaceholder />}>
      <LazySiteAssistPanel />
    </Suspense>
  );
}
