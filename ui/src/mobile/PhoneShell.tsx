import { useCallback, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { useOfflineReadingMode } from "@/contexts/OfflineReadingModeContext";
import { useAnyVoiceSessionActive } from "@/contexts/VoiceSessionContext";
import { useHaptic } from "@/hooks/use-haptic";
import { useKeyboardOpen } from "@/hooks/use-keyboard-open";
import { useMobilePreviewActive } from "@/lib/mobile-preview-store";
import { SidebarToggle } from "@/components/sidebar/SidebarToggle";
import { PhoneLaneSlotContext } from "@/components/shell/phone-lane";
import { SHELL_PHONE_ROW_PX, usePhoneShellRow } from "@/components/shell/usePhoneShellRow";
import {
  MOBILE_ASSIST_TABS_HEIGHT_PX,
  SiteAssistMobileTabs,
  useMobileAssistTabsVisible,
} from "@/site-assist/SiteAssistMobileTabs";
import BottomBar from "./BottomBar";
import { PhoneFrame } from "./PhoneFrame";
import PhoneMenu from "./PhoneMenu";
import { TopRow } from "./TopRow";

export interface PhoneShellProps {
  /** The status corner (ShellCorner), or null where there is none (Admin, offline reading). */
  corner: ReactNode | null;
  /** Whether the corner shows its full set (a chat route without tabs) or the bell alone. */
  cornerAnchor: "full" | "bell";
  /** The safe-mode warning, above everything but the clock's room. */
  banner?: ReactNode;
  /** The page: the /search scope strip, then <main>. */
  children: ReactNode;
}

/**
 * The app shell on a phone (private-repo/1p/plans/mobile-shell/): the phone's frame with the top row, the page and
 * the bottom bar as its rows, and the Menu. Layout renders it below the tablet breakpoint and the desktop's shell
 * above it; the page inside is the same either way. Today's menus are here as they were: the top row holds the
 * sidebar icon, the chat's controls and the corner, the assistant's strip stands in the row's lane or, on Admin, is a
 * row of its own, and the bar holds Chat, Home and Admin.
 */
export default function PhoneShell({ corner, cornerAnchor, banner = null, children }: PhoneShellProps) {
  const location = useLocation();
  const haptic = useHaptic();
  const offlineReadingMode = useOfflineReadingMode();
  // The chat's Preview full screen: the bar and the top row step aside so the preview has the whole screen. Set by
  // ChatArtifactWorkspace through an external store, since it lives below this shell's providers.
  const previewActive = useMobilePreviewActive();
  // The keyboard's one signal: a text field has focus (this shell is a phone's alone, so focus means the keyboard).
  const keyboardOpen = useKeyboardOpen();
  const voiceSessionActive = useAnyVoiceSessionActive();
  const barOpen = !(offlineReadingMode || previewActive || keyboardOpen || voiceSessionActive);
  // The top row: a phone page off Admin, outside offline reading mode and the full-screen Preview (usePhoneShellRow).
  const topRow = usePhoneShellRow();
  const assistTabs = useMobileAssistTabsVisible();
  const [laneSlot, setLaneSlot] = useState<HTMLDivElement | null>(null);

  // The Menu is tied to the route it was opened on. Navigation closes it in the same render, including browser
  // history and chat-list shortcuts that call navigate() directly.
  const [menuRouteKey, setMenuRouteKey] = useState<string | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuOpen = menuRouteKey === location.key;
  if (menuRouteKey !== null && (menuRouteKey !== location.key || offlineReadingMode)) {
    setMenuRouteKey(null);
  }
  const setMenuOpen = useCallback((open: boolean) => {
    setMenuRouteKey(open ? location.key : null);
  }, [location.key]);
  // The sidebar icon opens the Menu with the tap the bar's Menu button gave (private-repo/1p/plans/ui-shell/, B1
  // as overturned).
  const openMenu = useCallback(() => {
    haptic("light");
    setMenuOpen(true);
  }, [haptic, setMenuOpen]);

  const headRowsPx = (topRow ? SHELL_PHONE_ROW_PX : 0) + (assistTabs && !topRow ? MOBILE_ASSIST_TABS_HEIGHT_PX : 0);

  return (
    <PhoneLaneSlotContext.Provider value={topRow ? laneSlot : null}>
      <PhoneFrame
        headRowsPx={headRowsPx}
        banner={banner}
        topRow={topRow ? (
          <TopRow
            toggle={<SidebarToggle ref={menuButtonRef} drawer={{ open: menuOpen, onOpen: openMenu }} />}
            onLaneSlot={setLaneSlot}
            assist={assistTabs ? <SiteAssistMobileTabs placement="lane" /> : null}
            corner={corner}
            cornerAnchor={cornerAnchor}
          />
        ) : null}
        subRow={assistTabs && !topRow ? <SiteAssistMobileTabs placement="row" /> : null}
        edge={offlineReadingMode ? null : (
          <PhoneMenu open={menuOpen} onOpenChange={setMenuOpen} triggerRef={menuButtonRef} />
        )}
        // Kept mounted while it is hidden, so it slides down (and bounces back) rather than vanishing.
        bar={offlineReadingMode ? null : <BottomBar collapsed={!barOpen} onOpenMenu={() => setMenuOpen(true)} />}
        barOpen={barOpen}
        keyboardOpen={keyboardOpen}
      >
        {children}
      </PhoneFrame>
    </PhoneLaneSlotContext.Provider>
  );
}
