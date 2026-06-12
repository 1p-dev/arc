// ---------------------------------------------------------------------------
// Site Assist -- floating opener (the repurposed chat FAB)
// ---------------------------------------------------------------------------

import { useLocation } from "react-router-dom";
import { useIsMobile } from "@/hooks/use-mobile";
import { useSiteAssist } from "./SiteAssistContext";

/** Pages with their own inline chat keep their existing affordances. */
function hasInlineChat(pathname: string): boolean {
  return (
    pathname === "/" ||
    pathname.startsWith("/chat/") ||
    pathname.startsWith("/agents/")
  );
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

  // A surface with real coverage (anything beyond the generic fallback)
  // advertises itself with the rotating brand glow.
  const covered = activeDefinition.coverage.level !== "generic";

  return (
    <button
      onClick={open}
      title={covered ? `Site assist: ${activeDefinition.title}` : "Site assist"}
      className={`fixed right-6 w-14 h-14 rounded-full shadow-lg z-50 transition-transform hover:scale-105 ${
        covered ? "search-border-glow" : ""
      }`}
      style={{
        bottom: "calc(env(safe-area-inset-bottom, 0px) + var(--mobile-fab-bottom, 1.5rem))",
        background: "hsl(var(--brand-950))",
      }}
    >
      {/* Logo face on its own clipping layer -- the glow's ::after ring sits
          outside the button edge and must not be clipped. The mark SVG is
          transparent, so the navy circle shows through behind it. */}
      <span className="absolute inset-0 rounded-full overflow-hidden flex items-center justify-center">
        <img
          src="/easy-mark.svg"
          alt=""
          aria-hidden
          draggable={false}
          className="w-full h-full object-contain scale-110 pointer-events-none select-none"
        />
      </span>
    </button>
  );
}
