import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { isAdminPath } from "@/lib/admin-routes";
import { usePanelsOpen } from "@/lib/panels-open-store";
import { useSiteAssist } from "./SiteAssistContext";

/**
 * The side chat open beside a page hides the sidebar to float only, as tabs
 * beside a chat do (operator, 2026-10-13: "it should contract the sidebar in
 * the same way we do on the chat pages when the panels are open"). It uses the
 * same override (`requestHide`, private-repo/1p/plans/ui-shell/ B10), so the icon floats the
 * sidebar and never pins it, and the operator's own setting is never written.
 * Admin keeps its menu: the side chat is its standing column there. Mounted
 * inside Layout's SidebarCollapseProvider; renders nothing.
 */
export function SiteAssistSidebarFloat() {
  const { isOpen } = useSiteAssist();
  const { pathname } = useLocation();
  const isMobile = useIsMobile();
  const panelsOpen = usePanelsOpen();
  const { overrideHidden, requestHide, requestShow } = useSidebarCollapse();
  const wants = isOpen && !isMobile && !isAdminPath(pathname);
  // Whether this hid the sidebar, so it only gives back what it took: the tabs
  // beside a chat hold the same override and release it themselves.
  const hidHere = useRef(false);

  useEffect(() => {
    if (wants && !overrideHidden) {
      hidHere.current = true;
      requestHide();
    } else if (!wants && hidHere.current) {
      hidHere.current = false;
      if (!panelsOpen) requestShow();
    }
  }, [wants, overrideHidden, panelsOpen, requestHide, requestShow]);

  useEffect(
    () => () => {
      if (hidHere.current) requestShow();
    },
    [requestShow],
  );

  return null;
}
