// ---------------------------------------------------------------------------
// Site Assist -- floating opener (the repurposed chat FAB)
// ---------------------------------------------------------------------------

import { useLocation } from "react-router-dom";
import { MessageSquare, PanelRight, Settings } from "lucide-react";
import { useIsMobile } from "@/hooks/use-mobile";
import { SIDE_TOGGLE_CLASS } from "@/components/nav/side-toggle";
import { useSiteAssist } from "./SiteAssistContext";
import { isAdminPath } from "@/lib/admin-routes";
import { isSidekickPath } from "@/lib/chat-routes";
import { isInboxEntryPath } from "@/components/inbox-unified/inbox-entry-seam";
import { useInboxPanelState } from "@/lib/inbox/inbox-open";
import { isPageWindowPath } from "@/components/pages/apps-pages-api";
import { isItemWindowPath } from "@/lib/item-window-routes";

/** Only the dedicated chat surfaces hide the assist button: the homepage
 *  (the main chat), resumed-session routes, and the Sidekick side panel,
 *  which is a chat with its own header and footer in a 460 px web view.
 *  Everything else shows it -- a page that wants no assist can opt out via
 *  `hidden` on its definition. */
export function hasInlineChat(pathname: string): boolean {
  // The panel's own page under either of its bases (chat-routes.ts).
  return pathname === "/" || pathname.startsWith("/chat/") || isSidekickPath(pathname);
}

export default function SiteAssistButton() {
  const { isOpen, open, activeDefinition } = useSiteAssist();
  const { open: inboxModalOpen } = useInboxPanelState();
  const location = useLocation();
  const isMobile = useIsMobile();

  // Desktop-only for v1 (mobile collides with the bottom-tab nav, same as
  // the old ChatWidget FAB it replaces).
  if (isMobile || isOpen || inboxModalOpen) return null;
  if (hasInlineChat(location.pathname)) return null;
  // An open Inbox entry has the chat's reply box at the foot of its pane, and the launcher sat over its microphone at
  // 1280, 1440 and 1920 (18 Dec 2026). Like a chat, the entry's page has no launcher; the Inbox's lists keep it.
  if (isInboxEntryPath(location.pathname)) return null;
  // A configurable page in its own window (`/pages/window/<id>`) is the page alone, with no shell chrome or floating
  // launcher, matching the approved window mockup.
  if (isPageWindowPath(location.pathname)) return null;
  // A card or a to-do list in its own window is that item alone.
  if (isItemWindowPath(location.pathname)) return null;
  if (activeDefinition.hidden) return null;

  // In Admin the panel reopens from the side toggle at the top right rather
  // than the floating launcher. The panel auto-opens on arrival; this is how
  // you get it back after closing it. It is the open half of the toggle in the
  // panel's own header (SiteAssistPanel), on the same spot: right-3, centred on
  // the header's --subtab-height + 1px band, so closing and reopening is one
  // control that stays put (private-repo/1p/plans/panels/ ruling 31).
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
      type="button"
      onClick={open}
      title={covered ? `Help: ${activeDefinition.title}` : "Help"}
      aria-label={covered ? `Open Help: ${activeDefinition.title}` : "Open Help"}
      // !fixed: the old search-border-glow set `position: relative` on its
      // host and, being later in the cascade, beat the plain `fixed` utility,
      // which knocked the FAB out of fixed positioning. The ring used now
      // sets nothing on the host, but the marker stays so nothing can again.
      // z-40: matches the panel -- the launcher sits below full-screen modals,
      // not over them (operator call 2026-06-14). It already hides when the
      // panel is open, so the two never both paint.
      className="!fixed right-6 w-14 h-14 rounded-full shadow-lg z-40 transition-transform hover:scale-105"
      // A desktop's launcher (a phone has none, above): 24px off the window's foot.
      style={{
        bottom: "1.5rem",
        background: "hsl(var(--primary))",
      }}
    >
      {/* The rotating brand glow while a surface has real coverage: the
          compositor-only ring (.spin-glow-ring in index.css), because this
          launcher is on every page. */}
      {covered && <span aria-hidden className="spin-glow-ring" />}
      {/* The face is a chat bubble wearing Admin's cog: the side chat is the site's own helper, there to set
          things up (operator, 2026-10-13, in place of the Player One mark). The two icons are the phone tab bar's Chat
          and Admin, so the launcher says what it opens in the site's own words. The cog sits in a disc of the
          button's colour, which cuts it out of the bubble's corner. z-[1] lifts the face above the ring (z-0):
          in some browsers a masked gradient paints over in-flow content and swallows the button (the composer
          hit the same thing; see composer.tsx's queue-button wrapper). */}
      <span aria-hidden className="absolute inset-0 z-[1] flex items-center justify-center text-primary-foreground">
        <span className="relative">
          <MessageSquare className="h-6 w-6" strokeWidth={2} />
          <span className="absolute -bottom-1.5 -right-2 flex items-center justify-center rounded-full bg-primary p-px">
            <Settings className="h-3.5 w-3.5" strokeWidth={2.25} />
          </span>
        </span>
      </span>
    </button>
  );
}
