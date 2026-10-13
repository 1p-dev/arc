// ---------------------------------------------------------------------------
// Site Assist -- floating opener (the repurposed chat FAB)
// ---------------------------------------------------------------------------

import { useLocation } from "react-router-dom";
import { PanelRight } from "lucide-react";
import { useIsMobile } from "@/hooks/use-mobile";
import { SIDE_TOGGLE_CLASS } from "@/components/nav/side-toggle";
import { useSiteAssist } from "./SiteAssistContext";
import { isAdminPath } from "@/lib/admin-routes";
import { EASY_MARK_DATA_URI } from "@/lib/easy-mark";

/** Only the dedicated chat surfaces hide the assist button: the homepage
 *  (the main chat), resumed-session routes, and the Easy Rider side panel,
 *  which is a chat with its own header and footer in a 460 px web view.
 *  Everything else shows it -- a page that wants no assist can opt out via
 *  `hidden` on its definition. */
export function hasInlineChat(pathname: string): boolean {
  return pathname === "/" || pathname.startsWith("/chat/") || pathname.startsWith("/rider");
}

export default function SiteAssistButton() {
  const { isOpen, open, activeDefinition } = useSiteAssist();
  const location = useLocation();
  const isMobile = useIsMobile();

  // Desktop-only for v1 (mobile collides with the bottom-tab nav, same as
  // the old ChatWidget FAB it replaces).
  if (isMobile || isOpen) return null;
  if (hasInlineChat(location.pathname)) return null;
  if (activeDefinition.hidden) return null;

  // In Admin the panel reopens from the side toggle at the top right rather
  // than the floating launcher. The panel auto-opens on arrival; this is how
  // you get it back after closing it. It is the open half of the toggle in the
  // panel's own header (SiteAssistPanel), on the same spot: right-3, centred on
  // the header's --subtab-height + 1px band, so closing and reopening is one
  // control that stays put (planning/panels ruling 31).
  const isAdmin = isAdminPath(location.pathname);
  if (isAdmin) {
    return (
      <button
        type="button"
        onClick={open}
        title={`Help: ${activeDefinition.title}`}
        aria-label="Open Help"
        aria-expanded={false}
        className={`${SIDE_TOGGLE_CLASS} !fixed right-3 top-[calc((var(--subtab-height)+1px-2rem)/2)] z-40`}
      >
        <PanelRight className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
      </button>
    );
  }

  // A surface with real coverage (anything beyond the generic fallback)
  // advertises itself with the rotating brand glow.
  const covered = activeDefinition.coverage.level !== "generic";

  return (
    <button
      onClick={open}
      title={covered ? `Help: ${activeDefinition.title}` : "Help"}
      // !fixed: the old search-border-glow set `position: relative` on its
      // host and, being later in the cascade, beat the plain `fixed` utility,
      // which knocked the FAB out of fixed positioning. The ring used now
      // sets nothing on the host, but the marker stays so nothing can again.
      // z-40: matches the panel -- the launcher sits below full-screen modals,
      // not over them (operator call 2026-06-14). It already hides when the
      // panel is open, so the two never both paint.
      className="!fixed right-6 w-14 h-14 rounded-full shadow-lg z-40 transition-transform hover:scale-105"
      style={{
        bottom: "calc(env(safe-area-inset-bottom, 0px) + var(--mobile-fab-bottom, 1.5rem))",
        background: "hsl(var(--primary))",
      }}
    >
      {/* The rotating brand glow while a surface has real coverage: the
          compositor-only ring (.spin-glow-ring in index.css), because this
          launcher is on every page. */}
      {covered && <span aria-hidden className="spin-glow-ring" />}
      {/* Logo face on its own clipping layer -- the glow ring sits outside
          the button edge and must not be clipped. z-[1] lifts the face above
          the ring (z-0): in some browsers a masked gradient paints OVER
          in-flow content and swallows the button (the composer hit the same
          thing -- see composer.tsx's queue-button wrapper, which pairs its
          glow with a z-[1] child). The mark SVG is transparent, so the
          primary-tone circle shows through. */}
      <span className="absolute inset-0 z-[1] rounded-full overflow-hidden flex items-center justify-center">
        <img
          src={EASY_MARK_DATA_URI}
          alt=""
          aria-hidden
          draggable={false}
          className="w-full h-full object-contain scale-110 pointer-events-none select-none"
        />
      </span>
    </button>
  );
}
