import { useCallback } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useGateway } from "@/gateway/hooks";
import { patchCachedUiPrefs } from "@/gateway/uiPrefsCache";
import { useSidebarLayoutValue } from "@/hooks/useSidebarLayoutValue";
import {
  readUnsentSidebarLayout,
  showSidebarLayout,
  SIDEBAR_LAYOUT_PREFS_KEY,
  writeUnsentSidebarLayout,
  type SidebarLayout,
} from "@/lib/sidebar-layout";

/** Per-tab id sent with every write, so the tab can tell its own echo apart (`SidebarLayoutSync`). */
export const SIDEBAR_LAYOUT_SOURCE_ID = (() => {
  try {
    return crypto.randomUUID();
  } catch {
    return `sidebar-layout-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
})();

/**
 * Writes `layout` to the instance's ui.prefs, optimistically: the tab has already shown it. Until the instance takes
 * it, it is marked as unsent in this browser, so a write that fails (offline, a dropped connection, a tab closed
 * mid-write) is sent again when `SidebarLayoutSync` next connects, rather than lost to the instance's older value.
 */
export function sendSidebarLayout(gateway: GatewayClient, layout: SidebarLayout): void {
  writeUnsentSidebarLayout(layout);
  patchCachedUiPrefs(gateway, { [SIDEBAR_LAYOUT_PREFS_KEY]: layout });
  const taken = (answer: { ok?: boolean } | undefined) => {
    if (answer?.ok && readUnsentSidebarLayout() === layout) writeUnsentSidebarLayout(null);
  };
  try {
    void gateway
      .request("ui.prefs.set", { prefs: { [SIDEBAR_LAYOUT_PREFS_KEY]: layout }, sourceId: SIDEBAR_LAYOUT_SOURCE_ID })
      .then(taken, () => {});
  } catch {
    /* not connected: sent when the instance is back */
  }
}

/**
 * The person's sidebar layout choice and the way to change it (`lib/sidebar-layout.ts`). The change applies at once
 * in this tab and is written to the instance's ui.prefs so it follows the person to every browser.
 */
export function useSidebarLayout(): [SidebarLayout, (layout: SidebarLayout) => void] {
  const gateway = useGateway();
  const layout = useSidebarLayoutValue();
  const choose = useCallback(
    (next: SidebarLayout) => {
      showSidebarLayout(next);
      sendSidebarLayout(gateway, next);
    },
    [gateway],
  );
  return [layout, choose];
}
