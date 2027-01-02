import type { GatewayClient } from "@/gateway/client";
import { clearAllDeviceTokens } from "@/gateway/device-identity";
import { createPlayerOneAuthApi } from "@/gateway/playerOneAuthApi";
import { defaultConfig, getPlayerOneAuthUrl, isDirectMode, loadConfig, saveConfig } from "@/gateway/settings";
import { endSessionUrlFrom, leaveForEndSession } from "@/lib/platform-sign-in";

/**
 * Ends the operator's session at the auth server (when platform-backed) and clears local credentials. The one Log out
 * path, used by his own panel on desktop and as a phone sheet in both ribbon and Compact Sidebar layouts.
 */
export async function logoutOperatorSession(gateway: GatewayClient, onAfter?: () => void): Promise<void> {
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
  // leave for the auth server's sign-in and cancel this. The
  // page stays until the auth server answers, so the clear still runs.
  if (endSessionUrl) leaveForEndSession(endSessionUrl);
  saveConfig({ ...defaultConfig });
  clearAllDeviceTokens();
  gateway.disconnect();
  onAfter?.();
}
