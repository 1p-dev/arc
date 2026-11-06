import { useLocation } from "react-router-dom";
import { useOfflineReadingMode } from "@/contexts/OfflineReadingModeContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { isAdminPath } from "@/lib/admin-routes";
import { useMobilePreviewActive } from "@/lib/mobile-preview-store";

/**
 * The floating row on a phone (private-repo/1p/plans/ui-shell/, B1 as overturned, B34).
 * There is no top bar at any width: the sidebar icon floats at the top left
 * and the status corner at the top right, 10px down, 32px tall, as on the
 * desktop. A phone page has no room to keep its first row clear of them by
 * its own gutter (the desktop's 56px gutter is most of a phone's width), so
 * on a phone the page column starts below the row instead: this lane, the
 * row's 10px inset, its 32px controls and 10px under them, holds the two
 * floating ends and nothing is ever laid out beneath them. The lane is
 * unpainted page background, not a bar.
 */
export const SHELL_PHONE_ROW_PX = 52;

/**
 * How far in from each side something sharing the lane must start to clear
 * the two floating ends: the sidebar icon is 12px in and 32px wide, and the
 * bell, which is all the corner shows off the chat pages (B33), mirrors it;
 * plus a 6px gap, the mock's 50px that the chat controls clear the icon by.
 */
export const SHELL_PHONE_ROW_CLEAR_PX = 50;

/**
 * Whether the phone's floating row is on screen: a phone, off Admin (which
 * never had a bar and has neither the icon nor the corner, B4), outside
 * offline reading mode (which shows neither), and not while the chat's
 * Preview tab is full screen, where the row steps aside with the bottom bar
 * so the preview has the whole screen, as the bar did.
 */
export function usePhoneShellRow(): boolean {
  const isMobile = useIsMobile();
  const offlineReadingMode = useOfflineReadingMode();
  const previewFullscreen = useMobilePreviewActive();
  const { pathname } = useLocation();
  return isMobile && !offlineReadingMode && !previewFullscreen && !isAdminPath(pathname);
}
