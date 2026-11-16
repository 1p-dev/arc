import { useLocation } from "react-router-dom";
import { useIsMobile } from "@/hooks/use-mobile";
import { hasInlineChat } from "./SiteAssistButton";
import { useSiteAssist } from "./SiteAssistContext";

/**
 * Whether a phone page has an assistant to open from the top row (private-repo/1p/plans/mobile-shell/, section 04:
 * the page's assistant is a button and a sheet, Frank 2026-11-15). A surface that already holds a chat, deliberately
 * hides assist, or has only the generic fallback has none.
 */
export function usePhoneAssistAvailable(): boolean {
  const { activeDefinition } = useSiteAssist();
  const isMobile = useIsMobile();
  const location = useLocation();
  return (
    isMobile
    && !hasInlineChat(location.pathname)
    && !activeDefinition.hidden
    && activeDefinition.coverage.level !== "generic"
  );
}
