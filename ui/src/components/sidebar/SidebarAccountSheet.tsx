import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Sheet, SheetTrigger } from "@/components/ui/sheet";
import { saveConfig, defaultConfig, loadConfig, getPlayerOneAuthUrl, isDirectMode } from "@/gateway/settings";
import { createPlayerOneAuthApi } from "@/gateway/playerOneAuthApi";
import { clearAllDeviceTokens } from "@/gateway/device-identity";
import type { GatewayClient } from "@/gateway/client";
import { endSessionUrlFrom, leaveForEndSession } from "@/lib/platform-sign-in";
import { AccountPanel } from "./account-panel/AccountPanel";
import { accountPanelPlace, type AccountPanelPlace } from "./account-panel/account-panel-place";

export interface SidebarAccountSheetProps {
  drawer: boolean;
  /** Rendered avatar: an <img> when one resolves, otherwise the initials. */
  userAvatar: ReactNode;
  /** The operator's name and the line under it, from their contact card. */
  operatorName: string;
  operatorDescription?: string;
  /** The operator's own contact card, which the panel's head opens. */
  operatorCardPath: string;
  gateway: GatewayClient;
  /** Opens a page picked in the panel. */
  onOpen: (to: string) => void;
  onNavigate?: () => void;
  /** What opens the panel: the person's card, or their entry on the app rail. It takes a ref and the button's props. */
  children: ReactElement;
}

/** The account panel on whatever opens it, and what Log out does. */
export function SidebarAccountSheet({
  drawer,
  userAvatar,
  operatorName,
  operatorDescription,
  operatorCardPath,
  gateway,
  onOpen,
  onNavigate,
  children,
}: SidebarAccountSheetProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [place, setPlace] = useState<AccountPanelPlace>({ edge: 0, left: 0, nub: null });
  const changePanel = (open: boolean) => {
    if (open && !drawer) setPlace(accountPanelPlace(triggerRef.current, window.innerHeight));
    setPanelOpen(open);
  };
  // The rail's foot moves with the window's height, and zooming the page changes that height too.
  useEffect(() => {
    if (!panelOpen || drawer) return;
    const onResize = () => setPlace(accountPanelPlace(triggerRef.current, window.innerHeight));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [drawer, panelOpen]);
  const logOut = async () => {
    let endSessionUrl: string | null = null;
    if (!isDirectMode()) {
      try {
        const config = loadConfig();
        const api = createPlayerOneAuthApi(getPlayerOneAuthUrl(), () => config.sidecarToken);
        endSessionUrl = endSessionUrlFrom(await api.logout());
      } catch { /* best-effort */ }
    }
    // A platform-backed session ends at the auth server too, so the
    // next sign-in asks for the password again rather than silently
    // signing the person back in. The leave starts before the local
    // clear: the clear brings up the login page, which would otherwise
    // leave for the auth server's sign-in and cancel this (#68). The
    // page stays until the auth server answers, so the clear still runs.
    if (endSessionUrl) leaveForEndSession(endSessionUrl);
    saveConfig({ ...defaultConfig });
    clearAllDeviceTokens();
    gateway.disconnect();
    onNavigate?.();
  };
  return (
    <Sheet open={panelOpen} onOpenChange={changePanel}>
      {/* The open look keys on aria-expanded, never data-state (ui-components, B60). */}
      <SheetTrigger ref={triggerRef} asChild>
        {children}
      </SheetTrigger>
      <AccountPanel
        drawer={drawer}
        edge={place.edge}
        left={place.left}
        nub={place.nub}
        userAvatar={userAvatar}
        operatorName={operatorName}
        {...(operatorDescription ? { operatorDescription } : {})}
        operatorCardPath={operatorCardPath}
        onClose={() => setPanelOpen(false)}
        onOpen={onOpen}
        onHelp={onNavigate}
        onLogout={logOut}
      />
    </Sheet>
  );
}
