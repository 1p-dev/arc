import { useEffect, useRef } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { invalidateUiPrefsCache, loadUiPrefs, uiPrefsLoaded } from "@/gateway/uiPrefsCache";
import { sendSidebarLayout, SIDEBAR_LAYOUT_SOURCE_ID } from "@/hooks/useSidebarLayout";
import {
  DEFAULT_SIDEBAR_LAYOUT,
  getSidebarLayout,
  readSidebarLayout,
  readUnsentSidebarLayout,
  showSidebarLayout,
  SIDEBAR_LAYOUT_PREFS_KEY,
  writeUnsentSidebarLayout,
} from "@/lib/sidebar-layout";

/**
 * Keeps this tab's sidebar layout aligned with the instance's: read once connected (and again after a reconnect,
 * when a change may have been missed), and adopted from `ui.prefs.updated` when another tab or browser changes it.
 * A layout this browser chose that the instance never took (an offline or failed write) is newer, so it is sent
 * instead of overwritten. Mounted once by the app; draws nothing.
 */
export function SidebarLayoutSync() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const previousStatus = useRef<string | null>(null);

  useEffect(
    () =>
      gateway.on("ui.prefs.updated", (raw: unknown) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        const event = raw as { prefs?: unknown; sourceId?: unknown };
        const prefs = event.prefs;
        if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return;
        if (event.sourceId === SIDEBAR_LAYOUT_SOURCE_ID || !(SIDEBAR_LAYOUT_PREFS_KEY in prefs)) return;
        showSidebarLayout(readSidebarLayout((prefs as Record<string, unknown>)[SIDEBAR_LAYOUT_PREFS_KEY]));
      }),
    [gateway],
  );

  useEffect(() => {
    const previous = previousStatus.current;
    previousStatus.current = status;
    if (status !== "connected") return;
    const reconnected = previous !== null && previous !== "connected";
    if (reconnected) invalidateUiPrefsCache(gateway);
    let cancelled = false;
    const unsent = readUnsentSidebarLayout();
    if (unsent !== null) {
      if (unsent === getSidebarLayout()) {
        sendSidebarLayout(gateway, unsent);
        return;
      }
      // This tab shows another layout since (one the instance sent): the unsent one is no longer the newest.
      writeUnsentSidebarLayout(null);
    }
    // A choice made while the read is in flight is newer than the read, and wins.
    const before = getSidebarLayout();
    loadUiPrefs(gateway, { force: reconnected })
      .then((prefs) => {
        // A read that failed hands back what the cache held, which says nothing about the instance.
        if (cancelled || getSidebarLayout() !== before || !uiPrefsLoaded(gateway)) return;
        const stored = prefs[SIDEBAR_LAYOUT_PREFS_KEY];
        if (stored === undefined || stored === null) {
          // Nobody has chosen on this instance: this browser's choice stands, and is kept there.
          if (before !== DEFAULT_SIDEBAR_LAYOUT) sendSidebarLayout(gateway, before);
          return;
        }
        showSidebarLayout(readSidebarLayout(stored));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [gateway, status]);

  return null;
}
