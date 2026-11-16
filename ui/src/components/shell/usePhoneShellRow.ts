import { useOfflineReadingMode } from "@/contexts/OfflineReadingModeContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useMobilePreviewActive } from "@/lib/mobile-preview-store";

/**
 * The top row on a phone (private-repo/1p/plans/mobile-shell/, section 03; 44px since Frank's answer of
 * 2026-11-15). There is no top bar at any width: the sidebar icon stands at the top left and the status corner at the
 * top right, 32px tall, with 6px over and under them. The page column starts below the row, so nothing is ever laid
 * out beneath them. The row is unpainted page background, not a bar.
 */
export const SHELL_PHONE_ROW_PX = 44;

/** How far down the row its 32px controls stand: (SHELL_PHONE_ROW_PX - 32) / 2. */
export const SHELL_PHONE_ROW_INSET_PX = 6;

/**
 * How far in from each side something sharing the lane must start to clear
 * the two floating ends: the sidebar icon is 12px in and 32px wide, and the
 * bell, which is all the corner shows off the chat pages (B33), mirrors it;
 * plus a 6px gap, the mock's 50px that the chat controls clear the icon by.
 */
export const SHELL_PHONE_ROW_CLEAR_PX = 50;

/**
 * Whether the phone's top row is on screen: a phone, Admin included (its menu's icon is at the top left there as on
 * every page, mobile shell section 04; Admin still has no corner, B4), outside offline reading mode (which shows
 * neither), and not while the chat's Preview tab is full screen, where the row steps aside with the bottom bar so the
 * preview has the whole screen.
 */
export function usePhoneShellRow(): boolean {
  const isMobile = useIsMobile();
  const offlineReadingMode = useOfflineReadingMode();
  const previewFullscreen = useMobilePreviewActive();
  return isMobile && !offlineReadingMode && !previewFullscreen;
}
