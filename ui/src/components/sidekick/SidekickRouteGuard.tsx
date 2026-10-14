import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { usePresentation, usePresentationSearch } from "@/contexts/PresentationContext";
import { sidekickRedirectTarget } from "@/lib/sidekick-route-guard";

/**
 * The side panel has exactly one allowed page, its own (SIDEBAR.md,
 * "Navigation policy": "the webview should never show any other pages than
 * the Sidekick one"). The shells enforce that for links, which they hand to the
 * default browser; this enforces it for the site's own in-app navigations,
 * which never reach the shell. The agent avatars over the composer, the
 * dashboard's chat lists and a dozen other components call
 * `navigate("/chat/...")` with no idea they are inside the panel, and the
 * first one the operator pressed (2026-09-13) swapped the panel for the full
 * web app.
 *
 * So, while the window's presentation is the sidebar: a location off the
 * `/sidekick` routes is rebased onto them before it renders. A chat path becomes
 * its `/sidekick` equivalent (the same agent, the same session), anything else
 * becomes the panel's front page. The presentation parameters the window was
 * opened with ride along, so the page that lands still knows what it is.
 * Compact chat windows are not touched: `/chat` is their own route.
 */
export function SidekickRouteGuard({ children }: { children: ReactNode }) {
  const presentation = usePresentation();
  const search = usePresentationSearch();
  const location = useLocation();
  const target = sidekickRedirectTarget(presentation.sidebar, location.pathname, search);
  if (target !== null) {
    return <Navigate to={target} replace />;
  }
  return <>{children}</>;
}
